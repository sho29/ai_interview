// CoachAgent: one SQLite-backed Durable Object per user.
//
// - Holds memory/state: interviews, chat transcripts, reports and long-term "focus areas".
// - Talks to the browser over hibernatable WebSockets and streams Llama 3.3 tokens live.
// - Starts the FeedbackWorkflow when an interview ends and exposes RPC methods the
//   Workflow calls back into (load transcript, report progress, save the report).

import { DurableObject } from "cloudflare:workers";
import { streamChat } from "./llm";
import {
  buildInterviewerMessages,
  cleanAnswer,
  mergeFocusAreas,
  normalizeConfig,
  normalizePrefs,
} from "./prompts";
import type {
  ChatMessage,
  ClientMessage,
  InterviewConfig,
  InterviewStatus,
  InterviewSummary,
  Preferences,
  Report,
  ServerMessage,
  StateSnapshot,
  TranscriptBundle,
} from "./types";

type InterviewRow = {
  id: string;
  config: string;
  status: InterviewStatus;
  started_at: number;
  ended_at: number | null;
  grading_stage: string | null;
  score: number | null;
  workflow_id: string | null;
  focus_snapshot: string;
};

type MessageRow = {
  id: number;
  interview_id: string;
  role: "user" | "assistant";
  content: string;
  created_at: number;
};

const HISTORY_LIMIT = 15;
/** A grading run with no progress for this long may be restarted by the user. */
const STUCK_GRADING_MS = 5 * 60 * 1000;

/** An error whose message is safe and useful to show to the user. */
class UserError extends Error {}

export class CoachAgent extends DurableObject<Env> {
  private sql: SqlStorage;
  /** True while an LLM reply is streaming. In-memory only: the DO never hibernates mid-stream. */
  private generating = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS interviews (
        id             TEXT PRIMARY KEY,
        config         TEXT NOT NULL,
        status         TEXT NOT NULL,
        started_at     INTEGER NOT NULL,
        ended_at       INTEGER,
        grading_stage  TEXT,
        score          REAL,
        workflow_id    TEXT,
        focus_snapshot TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        interview_id TEXT NOT NULL,
        role         TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content      TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_interview ON messages (interview_id, id);
      CREATE TABLE IF NOT EXISTS reports (
        interview_id TEXT PRIMARY KEY,
        report       TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
    `);
  }

  // ---- WebSocket transport ----------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get("X-User-Id");
    if (userId) this.setKv("user_id", userId);

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: the DO can be evicted while sockets stay open between messages.
    this.ctx.acceptWebSocket(server);
    this.send(server, { type: "state", state: this.snapshot() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      this.send(ws, { type: "error", error: "Invalid message." });
      return;
    }

    try {
      switch (msg.type) {
        case "start":
          return await this.startInterview(msg.config);
        case "answer":
          return await this.handleAnswer(msg.text);
        case "retry":
          return await this.retryTurn();
        case "end":
          return await this.endInterview();
        case "regrade":
          return await this.regrade(String(msg.interviewId));
        case "view":
          return this.sendTranscript(ws, String(msg.interviewId));
        case "prefs":
          return this.savePrefs(msg.prefs);
        case "forget":
          return await this.forget();
        default:
          this.send(ws, { type: "error", error: "Unknown message type." });
      }
    } catch (err) {
      if (!(err instanceof UserError)) console.error("webSocketMessage failed", err);
      this.send(ws, {
        type: "error",
        error: err instanceof UserError ? err.message : "Something went wrong. Please try again.",
      });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    console.warn("WebSocket error", error);
  }

  // ---- Interview flow ----------------------------------------------------------------

  private async startInterview(input: Partial<InterviewConfig>): Promise<void> {
    this.assertIdle();
    const config = normalizeConfig(input);

    // Starting over: drop an untouched active interview, keep one with answers as "abandoned".
    const active = this.activeInterview();
    if (active) {
      if (this.countAnswers(active.id) === 0) this.deleteInterview(active.id);
      else
        this.sql.exec(
          "UPDATE interviews SET status = 'abandoned', ended_at = ? WHERE id = ?",
          Date.now(),
          active.id,
        );
    }

    const id = crypto.randomUUID();
    this.setKv("last_config", JSON.stringify(config));
    this.sql.exec(
      `INSERT INTO interviews (id, config, status, started_at, focus_snapshot)
       VALUES (?, ?, 'active', ?, ?)`,
      id,
      JSON.stringify(config),
      Date.now(),
      JSON.stringify(this.focusAreas()),
    );
    this.broadcastState();
    await this.interviewerTurn(this.requireInterview(id));
  }

  private async handleAnswer(input: unknown): Promise<void> {
    const text = cleanAnswer(input);
    if (!text) throw new UserError("Type or say an answer first.");
    const interview = this.activeInterview();
    if (!interview) throw new UserError("Start an interview first.");
    this.assertIdle();

    const history = this.messages(interview.id);
    if (history.at(-1)?.role !== "assistant") {
      throw new UserError("The interviewer hasn't asked a question yet. Press Retry.");
    }

    const message = this.insertMessage(interview.id, "user", text);
    this.broadcast({ type: "message", message });

    const asked = history.filter((m) => m.role === "assistant").length;
    if (asked >= parseConfig(interview.config).questions) {
      await this.finishInterview(interview);
    } else {
      await this.interviewerTurn(interview);
    }
  }

  private async retryTurn(): Promise<void> {
    const interview = this.activeInterview();
    if (!interview) throw new UserError("There is no active interview to retry.");
    this.assertIdle();
    if (this.messages(interview.id).at(-1)?.role === "assistant") {
      throw new UserError("It's your turn to answer.");
    }
    await this.interviewerTurn(interview);
  }

  private async endInterview(): Promise<void> {
    const interview = this.activeInterview();
    if (!interview) throw new UserError("There is no active interview.");
    this.assertIdle();
    await this.finishInterview(interview);
  }

  /** Streams one interviewer turn from Llama 3.3 to every connected tab, then persists it. */
  private async interviewerTurn(interview: InterviewRow): Promise<void> {
    this.assertIdle();
    this.generating = true;
    const streamId = crypto.randomUUID();
    let text = "";
    try {
      const prompt = buildInterviewerMessages(
        parseConfig(interview.config),
        parseList(interview.focus_snapshot),
        this.messages(interview.id),
      );
      this.broadcast({ type: "stream_start", interviewId: interview.id, streamId });
      for await (const delta of streamChat(this.env, prompt)) {
        text += delta;
        this.broadcast({ type: "token", streamId, delta });
      }
      text = text.trim();
      if (!text) throw new Error("Model returned an empty reply");
      const message = this.insertMessage(interview.id, "assistant", text);
      this.broadcast({ type: "stream_end", streamId, message });
    } catch (err) {
      console.error("Interviewer turn failed", err);
      this.broadcast({ type: "stream_end", streamId, message: null });
      throw new UserError("The interviewer couldn't respond (Workers AI error). Press Retry.");
    } finally {
      this.generating = false;
      this.broadcastState();
    }
  }

  private async finishInterview(interview: InterviewRow): Promise<void> {
    if (this.countAnswers(interview.id) === 0) {
      this.deleteInterview(interview.id);
      this.broadcastState();
      throw new UserError("Answer at least one question to get feedback.");
    }
    this.sql.exec(
      "UPDATE interviews SET status = 'grading', ended_at = ?, grading_stage = 'Queued' WHERE id = ?",
      Date.now(),
      interview.id,
    );
    await this.startGrading(interview.id);
  }

  private async startGrading(interviewId: string): Promise<void> {
    const userId = this.getKv("user_id");
    try {
      if (!userId) throw new Error("Unknown user id");
      const instance = await this.env.FEEDBACK_WORKFLOW.create({
        id: `${interviewId}-${Date.now().toString(36)}`,
        params: { userId, interviewId },
      });
      this.sql.exec(
        "UPDATE interviews SET status = 'grading', grading_stage = 'Queued', workflow_id = ? WHERE id = ?",
        instance.id,
        interviewId,
      );
    } catch (err) {
      console.error("Could not start FeedbackWorkflow", err);
      this.sql.exec(
        "UPDATE interviews SET status = 'failed', grading_stage = NULL WHERE id = ?",
        interviewId,
      );
      throw new UserError("Couldn't start grading. Use Retry grading to try again.");
    } finally {
      this.broadcastState();
    }
  }

  private async regrade(interviewId: string): Promise<void> {
    const interview = this.interview(interviewId);
    if (!interview) throw new UserError("Interview not found.");
    const stuck =
      interview.status === "grading" &&
      Date.now() - (interview.ended_at ?? 0) > STUCK_GRADING_MS;
    if (!["failed", "graded", "abandoned"].includes(interview.status) && !stuck) {
      throw new UserError("This interview can't be graded right now.");
    }
    if (this.countAnswers(interviewId) === 0) throw new UserError("There are no answers to grade.");
    this.sql.exec(
      "UPDATE interviews SET status = 'grading', ended_at = ?, grading_stage = 'Queued' WHERE id = ?",
      Date.now(),
      interviewId,
    );
    await this.startGrading(interviewId);
  }

  private savePrefs(input: unknown): void {
    this.setKv("prefs", JSON.stringify(normalizePrefs(input, this.prefs())));
    this.broadcastState();
  }

  private sendTranscript(ws: WebSocket, interviewId: string): void {
    if (!this.interview(interviewId)) throw new UserError("Interview not found.");
    this.send(ws, { type: "transcript", interviewId, messages: this.messages(interviewId) });
  }

  private async forget(): Promise<void> {
    this.assertIdle();
    const userId = this.getKv("user_id");
    await this.ctx.storage.deleteAll();
    this.migrate();
    if (userId) this.setKv("user_id", userId);
    this.broadcastState();
  }

  // ---- RPC surface used by FeedbackWorkflow ------------------------------------------

  async getTranscript(interviewId: string): Promise<TranscriptBundle> {
    const row = this.requireInterview(interviewId);
    return {
      config: parseConfig(row.config),
      messages: this.messages(interviewId).map(({ role, content }) => ({ role, content })),
      priorFocusAreas: parseList(row.focus_snapshot),
    };
  }

  async setGradingStage(interviewId: string, stage: string): Promise<void> {
    this.sql.exec(
      "UPDATE interviews SET grading_stage = ? WHERE id = ? AND status = 'grading'",
      stage,
      interviewId,
    );
    this.broadcast({ type: "grading", interviewId, stage });
  }

  async saveReport(interviewId: string, report: Report): Promise<void> {
    // The user may have cleared their data while the Workflow was running.
    if (!this.interview(interviewId)) return;
    this.sql.exec(
      "INSERT OR REPLACE INTO reports (interview_id, report, created_at) VALUES (?, ?, ?)",
      interviewId,
      JSON.stringify(report),
      report.createdAt,
    );
    this.sql.exec(
      "UPDATE interviews SET status = 'graded', grading_stage = NULL, score = ? WHERE id = ?",
      report.overallScore,
      interviewId,
    );
    // Long-term memory: the next interview will steer towards these areas.
    this.setKv("focus_areas", JSON.stringify(mergeFocusAreas(this.focusAreas(), report.nextFocus)));
    this.broadcastState();
  }

  async markGradingFailed(interviewId: string, reason: string): Promise<void> {
    console.error(`Grading failed for ${interviewId}: ${reason}`);
    this.sql.exec(
      "UPDATE interviews SET status = 'failed', grading_stage = NULL WHERE id = ? AND status = 'grading'",
      interviewId,
    );
    this.broadcastState();
  }

  /** Read-only snapshot, also served by GET /api/users/:id/state. */
  async getState(): Promise<StateSnapshot> {
    return this.snapshot();
  }

  // ---- State helpers -------------------------------------------------------------------

  private snapshot(): StateSnapshot {
    const rows = this.sql
      .exec<InterviewRow>("SELECT * FROM interviews ORDER BY started_at DESC LIMIT ?", HISTORY_LIMIT)
      .toArray();

    const counts = new Map<string, { asked: number; answers: number }>();
    for (const c of this.sql.exec<{ interview_id: string; asked: number; answers: number }>(
      `SELECT interview_id,
              SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END) AS asked,
              SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS answers
         FROM messages GROUP BY interview_id`,
    )) {
      counts.set(c.interview_id, { asked: c.asked, answers: c.answers });
    }

    const reports = new Map<string, Report>();
    for (const r of this.sql.exec<{ interview_id: string; report: string }>(
      "SELECT interview_id, report FROM reports",
    )) {
      reports.set(r.interview_id, JSON.parse(r.report) as Report);
    }

    const interviews: InterviewSummary[] = rows.map((r) => ({
      id: r.id,
      config: parseConfig(r.config),
      status: r.status,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      questionsAsked: counts.get(r.id)?.asked ?? 0,
      answers: counts.get(r.id)?.answers ?? 0,
      gradingStage: r.grading_stage,
      score: r.score,
      report: reports.get(r.id) ?? null,
    }));

    const stats = this.sql
      .exec<{ n: number; avg: number | null }>(
        "SELECT COUNT(*) AS n, AVG(score) AS avg FROM interviews WHERE status = 'graded'",
      )
      .one();

    const latest = interviews[0];
    return {
      memory: {
        focusAreas: this.focusAreas(),
        interviewsCompleted: stats.n,
        averageScore: stats.avg === null ? null : Math.round(stats.avg * 10) / 10,
      },
      interviews,
      current: latest ? { interview: latest, messages: this.messages(latest.id) } : null,
      generating: this.generating,
      prefs: this.prefs(),
      lastConfig: this.lastConfig(),
    };
  }

  private interview(id: string): InterviewRow | null {
    return this.sql.exec<InterviewRow>("SELECT * FROM interviews WHERE id = ?", id).toArray()[0] ?? null;
  }

  private requireInterview(id: string): InterviewRow {
    const row = this.interview(id);
    if (!row) throw new Error(`Interview ${id} not found`);
    return row;
  }

  private activeInterview(): InterviewRow | null {
    return (
      this.sql
        .exec<InterviewRow>(
          "SELECT * FROM interviews WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
        )
        .toArray()[0] ?? null
    );
  }

  private messages(interviewId: string): ChatMessage[] {
    return this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE interview_id = ? ORDER BY id", interviewId)
      .toArray()
      .map((m) => ({
        id: m.id,
        interviewId: m.interview_id,
        role: m.role,
        content: m.content,
        createdAt: m.created_at,
      }));
  }

  private insertMessage(interviewId: string, role: ChatMessage["role"], content: string): ChatMessage {
    const createdAt = Date.now();
    const { id } = this.sql
      .exec<{ id: number }>(
        "INSERT INTO messages (interview_id, role, content, created_at) VALUES (?, ?, ?, ?) RETURNING id",
        interviewId,
        role,
        content,
        createdAt,
      )
      .one();
    return { id, interviewId, role, content, createdAt };
  }

  private countAnswers(interviewId: string): number {
    return this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM messages WHERE interview_id = ? AND role = 'user'",
        interviewId,
      )
      .one().n;
  }

  private deleteInterview(id: string): void {
    this.sql.exec("DELETE FROM messages WHERE interview_id = ?", id);
    this.sql.exec("DELETE FROM reports WHERE interview_id = ?", id);
    this.sql.exec("DELETE FROM interviews WHERE id = ?", id);
  }

  private focusAreas(): string[] {
    return parseList(this.getKv("focus_areas"));
  }

  private prefs(): Preferences {
    return normalizePrefs(parseJson(this.getKv("prefs")));
  }

  private lastConfig(): InterviewConfig | null {
    const raw = this.getKv("last_config");
    return raw ? parseConfig(raw) : null;
  }

  private getKv(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private setKv(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", key, value);
  }

  private assertIdle(): void {
    if (this.generating) throw new UserError("The interviewer is still talking. One moment…");
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket closed
    }
  }

  private broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        // socket closed
      }
    }
  }

  private broadcastState(): void {
    this.broadcast({ type: "state", state: this.snapshot() });
  }
}

function parseConfig(json: string): InterviewConfig {
  return normalizeConfig(JSON.parse(json) as Partial<InterviewConfig>);
}

function parseJson(json: string | null): unknown {
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function parseList(json: string | null): string[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

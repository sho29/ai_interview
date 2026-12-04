// Interview Coach front end: voice-first and keyboard-first, vanilla JS, no build step.
//
// Design rule: everything Coach shows, it also says, and every action has a key, so a whole
// interview (setup -> answers -> feedback) can be done with the monitor turned off.

import { createRecorder } from "./js/recorder.js";
import {
  describeSetup,
  extractRole,
  formatClock,
  helpText,
  matchCommand,
  reportSections,
  takeSentences,
} from "./js/speech-text.js";
import { createVoice } from "./js/voice.js";

const $ = (id) => document.getElementById(id);

const GRADING_STAGES = ["Queued", "Reading transcript", "Scoring answers", "Writing coaching notes"];
const CLOSING_TEXT =
  "That's the end of our interview, thank you! I'm putting together your feedback report now. It usually takes under a minute.";
const LEVEL_TITLE = { intern: "Intern", junior: "Junior", mid: "Mid-level", senior: "Senior", staff: "Staff" };
const DEFAULT_PREFS = { voiceOutput: "voice", rate: 1, voiceName: "", confirmBeforeSend: true, sounds: true };
// macOS ships joke voices that would make Coach sound absurd; hide them from the picker.
const NOVELTY_VOICES = new Set([
  "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Good News", "Jester",
  "Organ", "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox",
]);

const userId = loadOrCreate("coach.userId", () => crypto.randomUUID());

let ws = null;
let reconnectDelay = 500;
let state = null; // StateSnapshot from the Durable Object
let viewingId = null; // interview shown in the chat pane
let lastCurrentId = null;
let initialStateSeen = false;
let formTouched = false;
let welcomePending = false;
let focusTalkWhenReady = false;
let focusReportWhenReady = false;
let voiceOn = false; // browsers allow audio only after a user gesture
let suppressTalkClickUntil = 0;
let endArmedUntil = 0;
let turn = { phase: "idle", purpose: "answer" }; // idle | recording | transcribing | pending
let reportCursor = { interviewId: null, index: -1 };
let prefs = loadPrefs();

const transcripts = new Map(); // interviewId -> ChatMessage[] for past interviews
const streams = new Map(); // streamId -> { interviewId, text, queued }
const statusSeen = new Map(); // interviewId -> last status, to announce transitions once

const emptyEl = $("empty");
const form = $("setup-form");
const voice = createVoice(() => prefs);
const recorder = createRecorder({
  maxSeconds: 180,
  onTick: (s) => setVoiceStatus(`Listening… ${formatClock(s)}`, true),
  onLimit: () => {
    voice.say("That's three minutes, so I've stopped recording.");
    stopRecording();
  },
});

// ---- Storage helpers (localStorage can throw in private mode) -------------------------

function loadOrCreate(key, make) {
  try {
    let value = localStorage.getItem(key);
    if (!value) {
      value = make();
      localStorage.setItem(key, value);
    }
    return value;
  } catch {
    return make();
  }
}

function loadPrefs() {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem("coach.prefs") ?? "{}") };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function cachePrefs() {
  try {
    localStorage.setItem("coach.prefs", JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

// ---- WebSocket --------------------------------------------------------------------

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/api/users/${encodeURIComponent(userId)}/ws`);
  setConn("connecting", "Connecting…");
  ws.addEventListener("open", () => {
    reconnectDelay = 500;
    setConn("online", "Connected");
  });
  ws.addEventListener("message", (event) => {
    try {
      handle(JSON.parse(event.data));
    } catch (err) {
      console.error("Bad message", err);
    }
  });
  ws.addEventListener("close", () => {
    setConn("offline", "Reconnecting…");
    streams.clear();
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  });
}

function send(msg, { quiet = false } = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  if (!quiet) notify("I'm not connected to the server yet. Trying again.");
  return false;
}

function setConn(kind, label) {
  const el = $("conn");
  el.dataset.state = kind;
  el.querySelector(".label").textContent = label;
}

function handle(msg) {
  switch (msg.type) {
    case "state": {
      state = msg.state;
      prefs = { ...DEFAULT_PREFS, ...state.prefs };
      cachePrefs();
      if (!initialStateSeen && !formTouched && state.lastConfig) fillForm(state.lastConfig);
      const currentId = state.current?.interview.id ?? null;
      if (currentId !== lastCurrentId) {
        lastCurrentId = currentId;
        viewingId = currentId;
      }
      if (viewingId && !state.interviews.some((i) => i.id === viewingId)) viewingId = currentId;
      announceTransitions(initialStateSeen);
      initialStateSeen = true;
      if (welcomePending) {
        welcomePending = false;
        voice.say(contextSummary(), { interrupt: true });
      }
      render();
      break;
    }
    case "message": {
      const cur = state?.current;
      if (cur && cur.interview.id === msg.message.interviewId && !cur.messages.some((m) => m.id === msg.message.id)) {
        cur.messages.push(msg.message);
      }
      render();
      break;
    }
    case "stream_start":
      streams.set(msg.streamId, { interviewId: msg.interviewId, text: "", queued: 0 });
      render();
      break;
    case "token": {
      const s = streams.get(msg.streamId);
      if (!s) break;
      s.text += msg.delta;
      speakAsItStreams(s);
      const bubble = document.querySelector(`[data-stream="${msg.streamId}"] .bubble`);
      if (bubble) {
        bubble.textContent = s.text;
        scrollToBottom();
      } else render();
      break;
    }
    case "stream_end": {
      const s = streams.get(msg.streamId);
      streams.delete(msg.streamId);
      const cur = state?.current;
      if (msg.message && cur && cur.interview.id === msg.message.interviewId) {
        if (!cur.messages.some((m) => m.id === msg.message.id)) cur.messages.push(msg.message);
        finishSpeaking(s, msg.message.content);
      }
      render();
      break;
    }
    case "grading": {
      for (const i of [state?.interviews.find((x) => x.id === msg.interviewId), state?.current?.interview]) {
        if (i && i.id === msg.interviewId) i.gradingStage = msg.stage;
      }
      render();
      break;
    }
    case "transcript":
      transcripts.set(msg.interviewId, msg.messages);
      render();
      break;
    case "error":
      voice.cue("error");
      notify(msg.error);
      render();
      break;
  }
}

// ---- Speaking Coach's turns ---------------------------------------------------------

/** Speak each sentence as soon as it has streamed in, instead of waiting for the whole reply. */
function speakAsItStreams(s) {
  if (!voiceOn || prefs.voiceOutput !== "voice" || s.interviewId !== state?.current?.interview.id) return;
  const { sentences, rest } = takeSentences(s.text.slice(s.queued));
  for (const sentence of sentences) voice.say(sentence);
  s.queued = s.text.length - rest.length;
}

function finishSpeaking(s, fullText) {
  if (!voiceOn) return;
  if (prefs.voiceOutput === "voice") {
    const remaining = s ? s.text.slice(s.queued) : fullText;
    if (remaining.trim()) voice.say(remaining);
  } else {
    voice.say(fullText);
  }
  focusTalkWhenReady = true;
  voice.whenIdle().then(() => {
    if (canAnswer()) voice.cue("turn");
  });
}

/** Spoken status changes: grading started, feedback ready, grading failed. */
function announceTransitions(live) {
  for (const i of state.interviews) {
    const before = statusSeen.get(i.id);
    statusSeen.set(i.id, i.status);
    if (!live || before === i.status || before === undefined) continue;
    if (i.status === "grading") {
      voice.say("Thanks, that's the end of the interview. I'm grading your answers now. It usually takes under a minute.");
    } else if (i.status === "graded" && i.report) {
      voice.cue("ready");
      focusReportWhenReady = true;
      viewingId = i.id;
      voice.say("Your feedback is ready.").then(() => playReport(0, i.id));
    } else if (i.status === "failed") {
      voice.cue("error");
      voice.say("Sorry, grading didn't finish. Use the Retry grading button, or start a new interview.");
    }
  }
}

// ---- Rendering --------------------------------------------------------------------

function render() {
  renderMemory();
  renderHistory();
  renderSettings();
  renderChat();
}

function renderMemory() {
  const memory = state?.memory;
  $("stat-count").textContent = memory ? String(memory.interviewsCompleted) : "0";
  $("stat-avg").textContent = memory?.averageScore != null ? `${memory.averageScore}/10` : "–";
  $("focus-chips").replaceChildren(
    ...(memory?.focusAreas ?? []).map((f) => el("span", { className: "chip", textContent: f })),
  );
  $("focus-empty").hidden = (memory?.focusAreas?.length ?? 0) > 0;
}

function renderHistory() {
  const items = state?.interviews ?? [];
  $("history-empty").hidden = items.length > 0;
  $("history").replaceChildren(
    ...items.map((i) => {
      const badge = statusBadge(i);
      const btn = el("button", { type: "button" });
      btn.setAttribute("aria-current", String(i.id === viewingId));
      btn.setAttribute(
        "aria-label",
        `${i.config.role}, ${LEVEL_TITLE[i.config.level] ?? i.config.level}, ${i.config.kind}, ${relativeTime(i.startedAt)}, ${badge.dataset.spoken}`,
      );
      btn.append(
        el("div", { className: "h-main" }, [
          el("div", { className: "h-title", textContent: i.config.role }),
          el("div", {
            className: "h-sub",
            textContent: `${LEVEL_TITLE[i.config.level] ?? i.config.level} · ${i.config.kind} · ${relativeTime(i.startedAt)}`,
          }),
        ]),
        badge,
      );
      btn.addEventListener("click", () => openInterview(i.id));
      return el("li", {}, [btn]);
    }),
  );
}

function statusBadge(i) {
  let node;
  if (i.status === "graded" && i.score != null) {
    const tone = i.score >= 7 ? "good" : i.score >= 5 ? "ok" : "bad";
    node = el("span", { className: `badge ${tone}`, textContent: `${i.score}/10` });
    node.dataset.spoken = `scored ${i.score} out of 10`;
  } else {
    const label = { active: "live", grading: "grading", failed: "failed", abandoned: "stopped" }[i.status] ?? i.status;
    node = el("span", { className: "badge", textContent: label });
    node.dataset.spoken = label;
  }
  node.setAttribute("aria-hidden", "true");
  return node;
}

function renderSettings() {
  $("pref-output").value = prefs.voiceOutput;
  if (document.activeElement !== $("pref-rate")) $("pref-rate").value = String(prefs.rate);
  $("rate-out").textContent = `${Number(prefs.rate).toFixed(1)}×`;
  $("pref-confirm").checked = prefs.confirmBeforeSend;
  $("pref-sounds").checked = prefs.sounds;
  const select = $("pref-voice");
  if ([...select.options].some((o) => o.value === prefs.voiceName)) select.value = prefs.voiceName;
  $("voice-gate").hidden = voiceOn;
}

function openInterview(id) {
  viewingId = id;
  if (id !== state?.current?.interview.id && !transcripts.has(id)) send({ type: "view", interviewId: id });
  render();
}

function viewedInterview() {
  if (!state || !viewingId) return null;
  return state.interviews.find((i) => i.id === viewingId) ?? null;
}

function viewedMessages(interview) {
  if (!interview) return [];
  if (state.current?.interview.id === interview.id) return state.current.messages;
  return transcripts.get(interview.id) ?? [];
}

function renderChat() {
  const interview = viewedInterview();
  const isCurrent = !!interview && state.current?.interview.id === interview.id;
  const messages = viewedMessages(interview);
  const box = $("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const focusedKey = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;

  // Header + progress
  if (interview) {
    const c = interview.config;
    $("chat-title").textContent = `${c.role} · ${LEVEL_TITLE[c.level] ?? c.level}`;
    const asked = messages.filter((m) => m.role === "assistant").length;
    $("chat-sub").textContent =
      interview.status === "active"
        ? `${cap(c.kind)} interview · question ${Math.max(asked, 1)} of ${c.questions}`
        : `${cap(c.kind)} interview · ${new Date(interview.startedAt).toLocaleString()}`;
    $("progress").hidden = interview.status !== "active";
    const answered = messages.filter((m) => m.role === "user").length;
    $("progress-bar").style.width = `${Math.min(100, (answered / c.questions) * 100)}%`;
  } else {
    $("chat-title").textContent = "Ready when you are";
    $("chat-sub").textContent = "Choose a role and start a mock interview.";
    $("progress").hidden = true;
  }

  const liveStreams = [...streams.entries()].filter(([, s]) => s.interviewId === interview?.id);
  const generating = isCurrent && (state.generating || liveStreams.length > 0);
  const active = isCurrent && interview.status === "active";
  const yourTurn = active && !generating && lastRole(messages) === "assistant";

  $("end-btn").hidden = !active;
  $("end-btn").disabled = generating;
  $("retry-btn").hidden = !(active && !generating && lastRole(messages) !== "assistant");
  $("back-btn").hidden = !state?.current || isCurrent;

  // Transcript
  const nodes = [];
  if (!interview) {
    nodes.push(emptyEl);
  } else {
    for (const m of messages) nodes.push(messageNode(m.role, m.content));
    for (const [streamId, s] of liveStreams) {
      const node = messageNode("assistant", s.text, true);
      node.dataset.stream = streamId;
      nodes.push(node);
    }
    if (generating && liveStreams.length === 0) nodes.push(typingNode());
    if (!isCurrent && !transcripts.has(interview.id)) {
      nodes.push(el("p", { className: "muted small", textContent: "Loading transcript…" }));
    }
    if (["grading", "graded", "failed"].includes(interview.status) && messages.length > 0) {
      nodes.push(messageNode("assistant", CLOSING_TEXT));
    }
    if (interview.status === "grading") nodes.push(gradingPanel(interview));
    if (interview.status === "failed") nodes.push(failedPanel(interview));
    if (interview.status === "abandoned" && interview.answers > 0) nodes.push(abandonedPanel(interview));
    if (interview.status === "graded" && interview.report) nodes.push(reportPanel(interview));
  }
  box.replaceChildren(...nodes);
  // Re-rendering replaces nodes; put keyboard focus back where it was.
  if (focusedKey) box.querySelector(`[data-key="${focusedKey}"]`)?.focus({ preventScroll: true });
  if (focusReportWhenReady) {
    const heading = box.querySelector('[data-key="report-h"]');
    if (heading) {
      heading.focus();
      focusReportWhenReady = false;
    }
  }
  if (nearBottom || generating) scrollToBottom();

  // Voice controls
  const talk = $("talk-btn");
  const phase = turn.phase;
  talk.disabled = !recorder.supported || phase === "transcribing" || !(yourTurn || phase === "recording");
  talk.classList.toggle("recording", phase === "recording");
  talk.classList.toggle("pending", phase === "pending");
  $("talk-label").textContent =
    phase === "recording" ? "Stop recording" : phase === "transcribing" ? "Transcribing…" : phase === "pending" ? "Add more" : "Answer by voice";
  $("redo-btn").hidden = phase !== "pending";
  $("repeat-btn").disabled = !lastQuestion();
  if (phase === "idle") {
    setVoiceStatus(
      !recorder.supported && active
        ? "Voice input needs microphone access (HTTPS or localhost)."
        : yourTurn
          ? "Your turn."
          : active && generating
            ? "Coach is speaking…"
            : "",
      false,
    );
  }

  // Typed answers
  const input = $("input");
  input.disabled = !yourTurn;
  input.placeholder = !interview
    ? "Start an interview to begin"
    : !isCurrent
      ? "Viewing a past interview"
      : yourTurn
        ? "Or type your answer…"
        : active
          ? "Coach is speaking…"
          : "Interview finished";
  $("send-btn").disabled = !yourTurn;

  if (focusTalkWhenReady && !talk.disabled && !isEditable(document.activeElement)) {
    talk.focus({ preventScroll: true });
    focusTalkWhenReady = false;
  }
}

function messageNode(role, text, streaming = false) {
  return el("div", { className: `msg ${role}${streaming ? " streaming" : ""}` }, [
    el("div", { className: "avatar", textContent: role === "assistant" ? "C" : "Y", ariaHidden: "true" }),
    el("div", { className: "bubble" }, [
      el("span", { className: "sr-only", textContent: role === "assistant" ? "Coach: " : "You: " }),
      text,
    ]),
  ]);
}

function typingNode() {
  return el("div", { className: "msg assistant" }, [
    el("div", { className: "avatar", textContent: "C", ariaHidden: "true" }),
    el("div", { className: "bubble typing", ariaLabel: "Coach is thinking" }, [el("span"), el("span"), el("span")]),
  ]);
}

function gradingPanel(interview) {
  const current = Math.max(0, GRADING_STAGES.indexOf(interview.gradingStage ?? "Queued"));
  return el("div", { className: "panel" }, [
    el("h3", { textContent: "Grading your interview" }),
    el(
      "ul",
      { className: "steps" },
      GRADING_STAGES.map((s, i) =>
        el("li", { className: i < current ? "done" : i === current ? "current" : "", textContent: s }),
      ),
    ),
    el("p", {
      className: "muted small",
      textContent: "Runs as a Cloudflare Workflow: each step is retried on its own if Workers AI hiccups.",
    }),
  ]);
}

function failedPanel(interview) {
  const btn = el("button", { className: "btn small", type: "button", textContent: "Retry grading" });
  btn.dataset.key = "regrade";
  btn.addEventListener("click", () => send({ type: "regrade", interviewId: interview.id }));
  return el("div", { className: "panel failed" }, [
    el("h3", { textContent: "Grading didn't finish" }),
    el("p", {
      className: "muted small",
      textContent: "Workers AI didn't return a usable report after several retries. Your transcript is saved.",
    }),
    btn,
  ]);
}

function abandonedPanel(interview) {
  const btn = el("button", { className: "btn small", type: "button", textContent: "Grade what I answered" });
  btn.dataset.key = "regrade";
  btn.addEventListener("click", () => send({ type: "regrade", interviewId: interview.id }));
  return el("div", { className: "panel" }, [
    el("h3", { textContent: "Interview stopped early" }),
    el("p", {
      className: "muted small",
      textContent: `You answered ${interview.answers} question(s) before starting a new interview.`,
    }),
    btn,
  ]);
}

function reportPanel(interview) {
  const r = interview.report;
  const sections = reportSections(r);
  const reading =
    reportCursor.interviewId === interview.id && reportCursor.index >= 0 ? sections[reportCursor.index]?.id : null;
  const mark = (node, id) => {
    node.dataset.section = id;
    if (id === reading) node.classList.add("reading");
    return node;
  };

  const score = el("div", { className: "score", ariaHidden: "true" }, [
    el("b", {}, [String(r.overallScore), el("small", { textContent: "/10" })]),
  ]);
  score.style.setProperty("--p", String(r.overallScore / 10));
  const heading = el("h3", { textContent: `Feedback report: ${r.overallScore} out of 10`, tabIndex: -1 });
  heading.dataset.key = "report-h";

  const head = mark(
    el("div", { className: "report-head" }, [
      score,
      el("div", {}, [
        heading,
        el("p", { className: "headline", textContent: r.headline }),
        r.progressNote ? el("p", { className: "progress-note", textContent: r.progressNote }) : null,
      ]),
    ]),
    "summary",
  );

  const actions = el("div", { className: "report-actions" }, [
    actionButton("listen", "Listen to feedback", "F", () => playReport(0, interview.id)),
    actionButton("prev", "Previous section", "P", () => playReport(-1, interview.id)),
    actionButton("next", "Next section", "N", () => playReport(1, interview.id)),
  ]);

  const comps = mark(
    el(
      "div",
      {},
      r.competencies.flatMap((c) => [
        el("div", { className: "comp" }, [
          el("span", { textContent: c.name }),
          el("div", { className: "comp-bar", ariaHidden: "true" }, [barFill(c.score / 5)]),
          el("strong", { textContent: `${c.score}/5`, ariaLabel: `${c.score} out of 5` }),
        ]),
        el("p", { className: "comp-ev", textContent: c.evidence }),
      ]),
    ),
    "skills",
  );

  const cols = el("div", { className: "cols" }, [
    mark(el("div", {}, [el("h4", { textContent: "What went well" }), list(r.strengths)]), "strengths"),
    mark(el("div", {}, [el("h4", { textContent: "What to improve" }), list(r.improvements)]), "improvements"),
  ]);

  const perQ = r.perQuestion.length
    ? mark(
        el("div", {}, [
          el("h4", { textContent: "Question by question" }),
          el(
            "ul",
            { className: "qlist" },
            r.perQuestion.map((q) =>
              el("li", {}, [
                el("span", {
                  className: `badge ${q.score >= 4 ? "good" : q.score >= 3 ? "ok" : "bad"}`,
                  textContent: `${q.score}/5`,
                  ariaLabel: `${q.score} out of 5`,
                }),
                el("div", {}, [el("strong", { textContent: q.question }), el("p", { textContent: q.comment })]),
              ]),
            ),
          ),
        ]),
        "questions",
      )
    : null;

  const rewrite = r.rewrite?.improvedAnswer
    ? mark(
        el("div", {}, [
          el("h4", { textContent: "A stronger answer" }),
          el("div", { className: "rewrite" }, [
            el("p", { className: "q", textContent: r.rewrite.question }),
            el("p", { textContent: r.rewrite.improvedAnswer }),
          ]),
        ]),
        "rewrite",
      )
    : null;

  const focus = r.nextFocus.length
    ? mark(
        el("div", {}, [
          el("h4", { textContent: "Coach will focus on next time" }),
          el("div", { className: "chips" }, r.nextFocus.map((f) => el("span", { className: "chip", textContent: f }))),
        ]),
        "focus",
      )
    : null;

  const again = el("button", { className: "btn small", type: "button", textContent: "Practice again with the same setup" });
  again.dataset.key = "again";
  again.addEventListener("click", () => startInterview(interview.config));

  return el("div", { className: "panel report" }, [
    head,
    actions,
    el("h4", { textContent: "Competencies" }),
    comps,
    cols,
    perQ,
    rewrite,
    focus,
    again,
  ]);
}

function actionButton(key, label, shortcut, onClick) {
  const btn = el("button", { className: "btn ghost small", type: "button" }, [`${label} `, el("kbd", { textContent: shortcut })]);
  btn.dataset.key = key;
  btn.addEventListener("click", () => {
    turnOnVoice();
    onClick();
  });
  return btn;
}

function barFill(p) {
  const d = el("div");
  d.style.width = `${Math.round(p * 100)}%`;
  return d;
}

function list(items) {
  return el("ul", {}, items.map((t) => el("li", { textContent: t })));
}

// ---- Interview actions --------------------------------------------------------------

function formConfig() {
  const data = new FormData(form);
  return {
    role: String(data.get("role") ?? "").trim() || "Software Engineer",
    level: String(data.get("level") ?? "mid"),
    kind: String(data.get("kind") ?? "mixed"),
    questions: Number(data.get("questions") ?? 5),
    jobDescription: String(data.get("jobDescription") ?? ""),
  };
}

function fillForm(config) {
  form.elements.role.value = config.role;
  form.elements.level.value = config.level;
  form.elements.kind.value = config.kind;
  form.elements.questions.value = String(config.questions);
  $("q-out").textContent = String(config.questions);
  form.elements.jobDescription.value = config.jobDescription ?? "";
}

function startInterview(config) {
  const cur = state?.current?.interview;
  if (
    cur &&
    cur.status === "active" &&
    cur.answers > 0 &&
    !confirm("Start a new interview? The current one will be kept in your history as stopped.")
  ) {
    return;
  }
  cancelRecording();
  if (send({ type: "start", config })) {
    focusTalkWhenReady = true;
    voice.say(`Starting ${describeSetup(config)}.`, { interrupt: true });
  }
}

function canAnswer() {
  const cur = state?.current;
  if (!cur || cur.interview.status !== "active") return false;
  const streaming = [...streams.values()].some((s) => s.interviewId === cur.interview.id);
  return !state.generating && !streaming && lastRole(cur.messages) === "assistant";
}

function needsRetry() {
  const cur = state?.current;
  if (!cur || cur.interview.status !== "active" || state.generating || streams.size) return false;
  return lastRole(cur.messages) !== "assistant";
}

function lastQuestion() {
  const cur = state?.current;
  if (!cur || cur.interview.status !== "active") return null;
  const last = [...cur.messages].reverse().find((m) => m.role === "assistant");
  return last?.content ?? null;
}

function repeatQuestion() {
  const q = lastQuestion();
  voice.say(q ?? "There's no question to repeat right now.", { interrupt: true });
}

function sendAnswer() {
  const input = $("input");
  const text = input.value.trim();
  if (!text || !canAnswer()) return;
  if (send({ type: "answer", text })) {
    input.value = "";
    autoresize();
    turn = { phase: "idle", purpose: "answer" };
    voice.stop();
    render();
  }
}

function endInterview() {
  cancelRecording();
  voice.stop();
  send({ type: "end" });
}

function armEnd() {
  if (Date.now() < endArmedUntil) {
    endArmedUntil = 0;
    endInterview();
  } else {
    endArmedUntil = Date.now() + 4000;
    voice.say("Press E again to end the interview and get feedback.", { interrupt: true });
  }
}

function runVoiceCommand(command) {
  switch (command) {
    case "repeat":
      return repeatQuestion();
    case "slower":
      return changeRate(-0.2);
    case "faster":
      return changeRate(0.2);
    case "help":
      return speakHelp();
    case "end":
      voice.say("Ending the interview.", { interrupt: true });
      return endInterview();
    case "skip":
      $("input").value = "I'd like to skip this question, please.";
      return sendAnswer();
  }
}

// ---- Voice input --------------------------------------------------------------------

async function startRecording(purpose) {
  if (!recorder.supported) {
    voice.say("Voice input isn't available in this browser. You can type your answer instead.", { interrupt: true });
    return;
  }
  voice.stop();
  try {
    await recorder.start();
  } catch (err) {
    console.warn("Microphone unavailable", err);
    turn = { phase: hasDraft() ? "pending" : "idle", purpose: "answer" };
    voice.cue("error");
    voice.say("I couldn't use the microphone. Allow microphone access for this site, or type your answer instead.", {
      interrupt: true,
    });
    render();
    return;
  }
  turn = { phase: "recording", purpose };
  voice.cue("listen");
  setVoiceStatus("Listening… 0:00", true);
  render();
}

function beginAnswer() {
  if (turn.phase === "transcribing") return voice.say("Still working on what you said. One moment.");
  if (!canAnswer()) {
    const busy = state?.generating || streams.size > 0;
    return voice.say(busy ? "Coach is still talking. One moment." : "It isn't your turn to answer yet.", { interrupt: true });
  }
  startRecording("answer");
}

async function stopRecording() {
  if (turn.phase !== "recording") return;
  const purpose = turn.purpose;
  turn = { phase: "transcribing", purpose };
  voice.cue("stop");
  setVoiceStatus("Transcribing…", false);
  render();

  let text = "";
  try {
    const recording = await recorder.stop();
    // Whisper tends to invent words for silence, so don't send near-silent clips.
    if (recording.seconds >= 0.5 && recording.level >= 0.003) text = await transcribe(recording.wav);
  } catch (err) {
    console.warn("Transcription failed", err);
    return endTurnWithoutText("Sorry, I couldn't transcribe that. Press Space to try again, or type your answer.");
  }
  if (!text) return endTurnWithoutText("I didn't catch anything. Press Space to try again.");
  if (purpose === "role") return applyRole(text);
  handleAnswerTranscript(text);
}

function cancelRecording() {
  if (turn.phase === "recording") recorder.cancel();
  turn = { phase: "idle", purpose: "answer" };
}

async function transcribe(wav) {
  const res = await fetch("/api/transcribe", { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
  if (!res.ok) throw new Error(`Transcription failed (${res.status})`);
  const data = await res.json();
  return String(data.text ?? "").trim();
}

function handleAnswerTranscript(text) {
  const input = $("input");
  const draft = input.value.trim();
  const command = draft ? null : matchCommand(text);
  if (command) {
    turn = { phase: "idle", purpose: "answer" };
    render();
    return runVoiceCommand(command);
  }
  input.value = draft ? `${draft} ${text}` : text;
  autoresize();
  if (!prefs.confirmBeforeSend) {
    turn = { phase: "idle", purpose: "answer" };
    return sendAnswer();
  }
  turn = { phase: "pending", purpose: "answer" };
  setVoiceStatus("Check your answer, then press Enter to send.", false);
  render();
  voice.say(`I heard: ${input.value} Press Enter to send, Space to add more, or R to record again.`, { interrupt: true });
}

function endTurnWithoutText(message) {
  turn = { phase: hasDraft() ? "pending" : "idle", purpose: "answer" };
  voice.cue("error");
  voice.say(message, { interrupt: true });
  render();
}

function hasDraft() {
  return $("input").value.trim().length > 0;
}

function redoAnswer() {
  $("input").value = "";
  autoresize();
  turn = { phase: "idle", purpose: "answer" };
  startRecording("answer");
}

async function recordRole() {
  turn = { phase: "idle", purpose: "role" };
  await voice.say("After the beep, say the role you're practicing for, then press Space.", { interrupt: true });
  startRecording("role");
}

function applyRole(text) {
  turn = { phase: "idle", purpose: "answer" };
  const role = extractRole(text);
  if (!role) return endTurnWithoutText("I didn't catch a role. Press V to try again.");
  form.elements.role.value = role;
  formTouched = true;
  voice.say(`Role set to ${role}. Press Enter to start ${describeSetup(formConfig())}.`, { interrupt: true });
  render();
}

// ---- Setup by keyboard --------------------------------------------------------------

function cycleSelect(name, title) {
  const select = form.elements[name];
  select.selectedIndex = (select.selectedIndex + 1) % select.options.length;
  formTouched = true;
  voice.say(`${title}: ${select.options[select.selectedIndex].text}.`, { interrupt: true });
}

function setQuestionCount(n) {
  form.elements.questions.value = String(n);
  $("q-out").textContent = String(n);
  formTouched = true;
  voice.say(`${n} questions.`, { interrupt: true });
}

// ---- Spoken feedback report -----------------------------------------------------------

function reportInterview(preferredId) {
  const graded = (i) => i && i.status === "graded" && i.report;
  const byId = (id) => state?.interviews.find((i) => i.id === id);
  if (graded(byId(preferredId))) return byId(preferredId);
  if (graded(viewedInterview())) return viewedInterview();
  return state?.interviews.find(graded) ?? null;
}

/** step 0 = summary (from the top), 1 = next section, -1 = previous section. */
function playReport(step, preferredId) {
  const interview = reportInterview(preferredId);
  if (!interview) {
    voice.say("There's no feedback yet. Finish an interview first.", { interrupt: true });
    return;
  }
  const sections = reportSections(interview.report);
  if (reportCursor.interviewId !== interview.id) reportCursor = { interviewId: interview.id, index: -1 };
  const index = step === 0 ? 0 : Math.max(0, reportCursor.index + step);
  if (index >= sections.length) {
    voice.say("That's the end of your feedback. Press F to hear the summary again, or Enter to start another interview.", {
      interrupt: true,
    });
    return;
  }
  reportCursor.index = index;
  const section = sections[index];
  const next = sections[index + 1];
  const tail = !next
    ? "That's everything. Press Enter to start another interview."
    : index === 0
      ? `Press N to hear the details, starting with ${next.title.toLowerCase()}.`
      : `Press N for ${next.title.toLowerCase()}, or P to go back.`;
  voice.say(`${section.title}. ${section.text} ${tail}`, { interrupt: true });
  render();
}

// ---- Help, welcome, settings ------------------------------------------------------------

function contextSummary() {
  if (!state) return "Connecting to your coach. One moment.";
  const cur = state.current?.interview;
  const messages = state.current?.messages ?? [];
  if (cur?.status === "active") {
    if (canAnswer()) {
      const asked = messages.filter((m) => m.role === "assistant").length;
      return `You have an interview in progress, on question ${asked} of ${cur.config.questions}. Coach asked: ${lastQuestion()} Press Space to answer, Q to hear the question again, or H for help.`;
    }
    if (needsRetry()) return "You have an interview in progress, but Coach's last reply didn't come through. Press Enter to try again.";
    return "You have an interview in progress. Coach is thinking about the next question.";
  }
  if (cur?.status === "grading") {
    return "Your last interview is being graded. I'll tell you as soon as the feedback is ready.";
  }
  const parts = ["Welcome to Interview Coach."];
  const latest = reportInterview();
  if (latest) parts.push(`Your last score was ${latest.report.overallScore} out of 10. Press F to hear that feedback.`);
  parts.push(`Press Enter to start ${describeSetup(formConfig())}.`);
  parts.push("Press V to say a different role, or H to hear all the options.");
  return parts.join(" ");
}

function speakHelp() {
  const active = state?.current?.interview.status === "active";
  voice.say(helpText({ active, pending: turn.phase === "pending", hasReport: !!reportInterview() }), { interrupt: true });
}

/** Returns true the first time, when audio actually gets unlocked. */
function turnOnVoice() {
  if (voiceOn) return false;
  voiceOn = true;
  voice.unlock();
  const gate = $("voice-gate");
  const gateHadFocus = document.activeElement === gate;
  gate.hidden = true;
  if (gateHadFocus) {
    const target = canAnswer() ? $("talk-btn") : $("start-btn");
    target.focus({ preventScroll: true });
  }
  return true;
}

function welcome() {
  if (!state) {
    welcomePending = true;
    return;
  }
  voice.say(contextSummary(), { interrupt: true });
}

function updatePrefs(patch) {
  prefs = { ...prefs, ...patch };
  cachePrefs();
  send({ type: "prefs", prefs: patch }, { quiet: true });
  renderSettings();
}

function changeRate(delta) {
  const rate = Math.round(Math.min(2.5, Math.max(0.5, prefs.rate + delta)) * 10) / 10;
  updatePrefs({ rate });
  voice.say(rate === prefs.rate && (rate === 0.5 || rate === 2.5) ? `Speed ${rate}, the limit.` : `Speed ${rate}.`, {
    interrupt: true,
  });
}

function populateVoices() {
  const select = $("pref-voice");
  const lang = (navigator.language || "en").slice(0, 2).toLowerCase();
  const voices = voice
    .voices()
    .filter((v) => v.lang.toLowerCase().startsWith(lang) && !NOVELTY_VOICES.has(v.name))
    .sort((a, b) => Number(b.localService) - Number(a.localService) || a.name.localeCompare(b.name));
  select.replaceChildren(
    el("option", { value: "", textContent: "System default" }),
    ...voices.map((v) => el("option", { value: v.name, textContent: `${v.name} (${v.lang})` })),
  );
  select.value = voices.some((v) => v.name === prefs.voiceName) ? prefs.voiceName : "";
}

// ---- Keyboard -------------------------------------------------------------------------

function isEditable(node) {
  if (!node || node === document.body) return false;
  if (node.isContentEditable) return true;
  if (node.tagName === "TEXTAREA" || node.tagName === "SELECT") return true;
  if (node.tagName === "INPUT") return !["checkbox", "radio", "range", "button", "submit"].includes(node.type);
  return false;
}

function isNativeControl(node) {
  if (!node || node === $("talk-btn")) return false;
  return ["BUTTON", "A", "SUMMARY"].includes(node.tagName) || node.tagName === "INPUT";
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
  const target = e.target;
  const editing = isEditable(target);

  if (!voiceOn) {
    turnOnVoice();
    if (!editing) {
      e.preventDefault();
      welcome();
    }
    return;
  }
  if (editing) {
    if (e.key === "Escape") {
      target.blur();
      voice.say("Shortcuts on.", { interrupt: true });
    }
    return;
  }
  if (isNativeControl(target) && (e.key === " " || e.key === "Enter")) return;
  if (target === $("talk-btn") && (e.key === " " || e.key === "Enter")) suppressTalkClickUntil = Date.now() + 700;
  if (handleShortcut(e.key)) e.preventDefault();
});

function handleShortcut(rawKey) {
  const active = state?.current?.interview.status === "active";
  const key = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
  switch (key) {
    case " ":
      if (turn.phase === "recording") stopRecording();
      else if (active) beginAnswer();
      else return false;
      return true;
    case "Enter":
      if (turn.phase === "pending") sendAnswer();
      else if (active && needsRetry()) send({ type: "retry" });
      else if (!active && turn.phase === "idle") startInterview(formConfig());
      else return false;
      return true;
    case "Escape":
      if (turn.phase === "recording") {
        cancelRecording();
        voice.say("Recording cancelled.", { interrupt: true });
        render();
      } else voice.stop();
      return true;
    case "s":
      voice.stop();
      return true;
    case "r":
      if (turn.phase !== "pending") return false;
      redoAnswer();
      return true;
    case "q":
      repeatQuestion();
      return true;
    case "[":
    case "-": // for keyboard layouts where [ needs AltGr
      changeRate(-0.1);
      return true;
    case "]":
    case "=":
    case "+":
      changeRate(0.1);
      return true;
    case "h":
    case "?":
      speakHelp();
      return true;
    case "e":
      if (!active) return false;
      armEnd();
      return true;
    case "f":
      playReport(0);
      return true;
    case "n":
      playReport(1);
      return true;
    case "p":
      playReport(-1);
      return true;
    case "v":
      if (active || turn.phase !== "idle") return false;
      recordRole();
      return true;
    case "l":
      if (active) return false;
      cycleSelect("level", "Level");
      return true;
    case "t":
      if (active) return false;
      cycleSelect("kind", "Interview type");
      return true;
    default:
      if (/^[3-8]$/.test(key) && !active) {
        setQuestionCount(Number(key));
        return true;
      }
      return false;
  }
}

// ---- Mouse / form wiring ----------------------------------------------------------------

document.addEventListener("pointerdown", () => turnOnVoice());

$("voice-gate").addEventListener("click", () => {
  if (turnOnVoice()) welcome();
});

$("talk-btn").addEventListener("click", () => {
  if (Date.now() < suppressTalkClickUntil) return;
  turnOnVoice();
  if (turn.phase === "recording") stopRecording();
  else if (turn.phase === "pending") startRecording("answer");
  else beginAnswer();
});
$("redo-btn").addEventListener("click", redoAnswer);
$("repeat-btn").addEventListener("click", repeatQuestion);

form.addEventListener("submit", (e) => {
  e.preventDefault();
  startInterview(formConfig());
});
form.addEventListener("input", () => (formTouched = true));
const range = form.elements.questions;
range.addEventListener("input", () => ($("q-out").textContent = range.value));

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  sendAnswer();
});
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendAnswer();
  }
});
$("input").addEventListener("input", autoresize);

$("end-btn").addEventListener("click", () => {
  if (confirm("End the interview now and get feedback on the answers so far?")) endInterview();
});
$("retry-btn").addEventListener("click", () => send({ type: "retry" }));
$("back-btn").addEventListener("click", () => {
  viewingId = state?.current?.interview.id ?? null;
  render();
});
$("forget-btn").addEventListener("click", () => {
  if (confirm("Delete all your interviews, reports, remembered focus areas and voice settings? This can't be undone.")) {
    transcripts.clear();
    statusSeen.clear();
    send({ type: "forget" });
  }
});

$("pref-output").addEventListener("change", (e) => {
  const voiceOutput = e.target.value;
  voice.stop();
  updatePrefs({ voiceOutput });
  if (voiceOutput === "voice") voice.say("Built-in voice is on.");
  if (voiceOutput === "screenreader") voice.say("Screen reader mode is on. I'll send everything to your screen reader.");
});
$("pref-rate").addEventListener("input", (e) => ($("rate-out").textContent = `${Number(e.target.value).toFixed(1)}×`));
$("pref-rate").addEventListener("change", (e) => {
  updatePrefs({ rate: Number(e.target.value) });
  voice.say("This is my new speed.", { interrupt: true });
});
$("pref-voice").addEventListener("change", (e) => {
  updatePrefs({ voiceName: e.target.value });
  voice.say("This is how I'll sound.", { interrupt: true });
});
$("pref-confirm").addEventListener("change", (e) => updatePrefs({ confirmBeforeSend: e.target.checked }));
$("pref-sounds").addEventListener("change", (e) => {
  updatePrefs({ sounds: e.target.checked });
  voice.cue("turn");
});
$("test-voice").addEventListener("click", () => {
  turnOnVoice();
  voice.say("Hi, I'm Coach. This is how I'll sound during your interview.", { interrupt: true });
});

if ("speechSynthesis" in window) {
  populateVoices();
  window.speechSynthesis.addEventListener?.("voiceschanged", populateVoices);
}

// ---- Utilities ------------------------------------------------------------------------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  const { ariaHidden, ariaLabel, ...rest } = props;
  Object.assign(node, rest);
  if (ariaHidden) node.setAttribute("aria-hidden", ariaHidden);
  if (ariaLabel) node.setAttribute("aria-label", ariaLabel);
  for (const child of children) if (child != null) node.append(child);
  return node;
}

function setVoiceStatus(text, live) {
  const status = $("voice-status");
  status.textContent = text;
  status.classList.toggle("live", !!live);
}

function lastRole(messages) {
  return messages.length ? messages[messages.length - 1].role : null;
}

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function relativeTime(ts) {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function autoresize() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

function scrollToBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
}

let toastTimer = null;
/** Shows a message on screen and says it out loud. */
function notify(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
  voice.say(text, { interrupt: true });
}

connect();

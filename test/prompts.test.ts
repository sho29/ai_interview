import { describe, expect, it } from "vitest";
import {
  COMPETENCIES,
  HISTORY_WINDOW,
  MAX_FOCUS_AREAS,
  buildInterviewerMessages,
  cleanAnswer,
  extractJson,
  mergeFocusAreas,
  normalizeCoaching,
  normalizeConfig,
  normalizeGrading,
} from "../src/prompts";

describe("normalizeConfig", () => {
  it("fills defaults for missing or invalid fields", () => {
    expect(normalizeConfig(undefined)).toEqual({
      role: "Software Engineer",
      level: "mid",
      kind: "mixed",
      questions: 5,
      jobDescription: "",
    });
    const cfg = normalizeConfig({ role: "  ", level: "ceo" as never, kind: "trivia" as never, questions: NaN });
    expect(cfg.role).toBe("Software Engineer");
    expect(cfg.level).toBe("mid");
    expect(cfg.kind).toBe("mixed");
    expect(cfg.questions).toBe(5);
  });

  it("clamps question count and trims long input", () => {
    expect(normalizeConfig({ questions: 99 }).questions).toBe(8);
    expect(normalizeConfig({ questions: 1 }).questions).toBe(3);
    expect(normalizeConfig({ role: "x".repeat(500) }).role).toHaveLength(80);
    expect(normalizeConfig({ jobDescription: "y".repeat(10_000) }).jobDescription).toHaveLength(4000);
  });

  it("strips control characters", () => {
    expect(normalizeConfig({ role: "Data\u0000 Engineer\n" }).role).toBe("Data  Engineer");
    expect(cleanAnswer("line one\nline two\u0007")).toBe("line one\nline two");
  });
});

describe("buildInterviewerMessages", () => {
  const config = normalizeConfig({ role: "Backend Engineer", level: "senior", kind: "technical", questions: 4 });

  it("starts with a system prompt and a synthetic user turn", () => {
    const msgs = buildInterviewerMessages(config, [], []);
    expect(msgs[0].role).toBe("system");
    expect(msgs[0].content).toContain("senior-level Backend Engineer");
    expect(msgs[0].content).toContain("question 1 of 4");
    expect(msgs[1]).toEqual({ role: "user", content: expect.stringContaining("ready") });
  });

  it("tracks progress and flags the final question", () => {
    const history = [
      { role: "user" as const, content: "ready" },
      { role: "assistant" as const, content: "Q1" },
      { role: "user" as const, content: "A1" },
      { role: "assistant" as const, content: "Q2" },
      { role: "user" as const, content: "A2" },
      { role: "assistant" as const, content: "Q3" },
      { role: "user" as const, content: "A3" },
    ];
    const msgs = buildInterviewerMessages(config, [], history);
    expect(msgs[0].content).toContain("question 4 of 4");
    expect(msgs[0].content).toContain("final question");
    expect(msgs.at(-1)).toEqual({ role: "user", content: "A3" });
  });

  it("injects long-term memory and the job description", () => {
    const withJd = { ...config, jobDescription: "Kafka, Go, on-call" };
    const sys = buildInterviewerMessages(withJd, ["quantify impact"], [])[0].content;
    expect(sys).toContain('"quantify impact"');
    expect(sys).toContain("<job_description>\nKafka, Go, on-call\n</job_description>");
  });

  it("keeps only a recent window of history", () => {
    const history = Array.from({ length: 60 }, (_, i) => ({
      role: (i % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
      content: `m${i}`,
    }));
    const msgs = buildInterviewerMessages(config, [], history);
    const convo = msgs.filter((m) => m.role !== "system");
    // window plus the synthetic opening user turn (window starts with an assistant turn)
    expect(convo.length).toBe(HISTORY_WINDOW + 1);
    expect(convo.at(-1)?.content).toBe("m59");
  });
});

describe("normalizeGrading", () => {
  it("returns all five competencies in order with clamped scores", () => {
    const g = normalizeGrading({
      overall_score: 42,
      competencies: [
        { name: "structure", score: 9, evidence: "Used STAR." },
        { name: "Communication", score: 0, evidence: "" },
      ],
      per_question: [{ question: "Q1", score: 3.6, comment: "ok" }, { question: "", score: 2 }],
    });
    expect(g.competencies.map((c) => c.name)).toEqual([...COMPETENCIES]);
    expect(g.competencies[1]).toMatchObject({ name: "Structure", score: 5 });
    expect(g.competencies[0]).toMatchObject({ name: "Communication", score: 1, evidence: "No evidence given." });
    expect(g.overallScore).toBe(10);
    expect(g.perQuestion).toEqual([{ question: "Q1", score: 4, comment: "ok" }]);
  });

  it("derives an overall score when the model omits it", () => {
    const g = normalizeGrading({ competencies: COMPETENCIES.map((name) => ({ name, score: 3, evidence: "x" })) });
    expect(g.overallScore).toBe(6);
  });

  it("survives garbage", () => {
    expect(() => normalizeGrading("nope")).not.toThrow();
    expect(normalizeGrading(null).competencies).toHaveLength(5);
  });
});

describe("normalizeCoaching", () => {
  it("accepts snake_case output and caps list sizes", () => {
    const c = normalizeCoaching({
      headline: "Nice",
      progress_note: "Better at STAR",
      strengths: ["a", "b", "c", "d"],
      improvements: ["x", 5, ""],
      next_focus: ["quantify impact", "this tag is far too long to be a useful short tag at all"],
      rewrite: { question: "Q", improved_answer: "A" },
    });
    expect(c.strengths).toHaveLength(3);
    expect(c.improvements).toEqual(["x"]);
    expect(c.nextFocus[1].length).toBeLessThanOrEqual(40);
    expect(c.rewrite).toEqual({ question: "Q", improvedAnswer: "A" });
    expect(c.progressNote).toBe("Better at STAR");
  });
});

describe("mergeFocusAreas", () => {
  it("puts newest first, de-duplicates case-insensitively and caps", () => {
    expect(mergeFocusAreas(["STAR structure", "conciseness"], ["Quantify impact", "star structure"])).toEqual([
      "Quantify impact",
      "star structure",
      "conciseness",
    ]);
    const many = Array.from({ length: 10 }, (_, i) => `skill ${i}`);
    expect(mergeFocusAreas(many, [])).toHaveLength(MAX_FOCUS_AREAS);
  });
});

describe("extractJson", () => {
  it("parses plain JSON, fenced JSON and JSON with chatter", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a": {"b": "}"}}\n```')).toEqual({ a: { b: "}" } });
    expect(extractJson('Sure! Here it is: {"ok": true} Hope that helps.')).toEqual({ ok: true });
  });

  it("throws when there is no object", () => {
    expect(() => extractJson("no json here")).toThrow();
  });
});

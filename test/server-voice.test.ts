// Server-side pieces added for the voice-first version.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREFS,
  buildInterviewerMessages,
  coachingMessages,
  gradingMessages,
  normalizeCoaching,
  normalizeConfig,
  normalizeGrading,
  normalizePrefs,
} from "../src/prompts";
import { cleanTranscript, toBase64 } from "../src/speech";

const bundle = {
  config: normalizeConfig({ role: "Data Analyst" }),
  messages: [
    { role: "assistant" as const, content: "Tell me about a project." },
    { role: "user" as const, content: "um so I built a dashboard in like two weeks" },
  ],
  priorFocusAreas: [],
};

describe("speech-aware prompts", () => {
  it("tells the interviewer to write for the ear and expect transcribed speech", () => {
    const sys = buildInterviewerMessages(bundle.config, [], [])[0].content;
    expect(sys).toContain("read aloud by a speech synthesizer");
    expect(sys).toContain("speech-to-text transcriptions");
    expect(sys).toContain("under 70 words");
  });

  it("tells the grader not to penalise transcription errors", () => {
    const grading = gradingMessages(bundle)[1].content;
    expect(grading).toContain("Ignore misheard words, filler words and missing punctuation");
  });

  it("asks the coach for a summary written to be heard", () => {
    const coaching = coachingMessages(bundle, normalizeGrading({}))[1].content;
    expect(coaching).toContain("spoken_summary");
    expect(normalizeCoaching({ spoken_summary: " You scored six. " }).spokenSummary).toBe("You scored six.");
    expect(normalizeCoaching({}).spokenSummary).toBe("");
  });
});

describe("normalizePrefs", () => {
  it("returns defaults for missing or invalid input", () => {
    expect(normalizePrefs(undefined)).toEqual(DEFAULT_PREFS);
    expect(normalizePrefs({ voiceOutput: "loud", rate: "fast", sounds: "yes" })).toEqual(DEFAULT_PREFS);
  });

  it("merges a partial update onto the current preferences", () => {
    const current = { ...DEFAULT_PREFS, voiceOutput: "screenreader" as const, rate: 1.8 };
    expect(normalizePrefs({ sounds: false }, current)).toEqual({ ...current, sounds: false });
  });

  it("clamps and rounds the speech rate", () => {
    expect(normalizePrefs({ rate: 9 }).rate).toBe(2.5);
    expect(normalizePrefs({ rate: 0.1 }).rate).toBe(0.5);
    expect(normalizePrefs({ rate: 1.234 }).rate).toBe(1.2);
  });
});

describe("speech helpers", () => {
  it("base64-encodes large buffers without overflowing the stack", () => {
    const bytes = new Uint8Array(200_000).map((_, i) => i % 256);
    const b64 = toBase64(bytes);
    const decoded = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(bytes);
  });

  it("cleans Whisper output", () => {
    expect(cleanTranscript("  Hello   there\n world ")).toBe("Hello there world");
    expect(cleanTranscript(undefined)).toBe("");
  });
});

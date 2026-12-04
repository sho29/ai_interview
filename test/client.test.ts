// Pure browser-side logic for the voice interface (public/js/*.js).
import { describe, expect, it } from "vitest";
import {
  describeSetup,
  extractRole,
  forSpeech,
  formatClock,
  helpText,
  matchCommand,
  reportSections,
  splitForSpeech,
  takeSentences,
} from "../public/js/speech-text.js";
import { encodeWav, rms } from "../public/js/wav.js";

describe("takeSentences", () => {
  it("releases finished sentences and keeps the unfinished tail", () => {
    const out = takeSentences("Thanks for sharing that. Now tell me about a time you fail");
    expect(out.sentences).toEqual(["Thanks for sharing that."]);
    expect(out.rest).toBe("Now tell me about a time you fail");
  });

  it("merges very short fragments and does not split on abbreviations", () => {
    expect(takeSentences("Got it. Thanks for that answer. ").sentences).toEqual(["Got it. Thanks for that answer."]);
    expect(takeSentences("I worked with Dr. Smith on the data pipeline. Next").sentences).toEqual([
      "I worked with Dr. Smith on the data pipeline.",
    ]);
  });

  it("handles questions and closing quotes", () => {
    const out = takeSentences('How did you handle it? She said "ship it." Then ');
    expect(out.sentences).toEqual(["How did you handle it?", 'She said "ship it."']);
  });
});

describe("splitForSpeech", () => {
  it("splits finished text into utterances, including the last one", () => {
    expect(splitForSpeech("This is the first sentence. And this is the second one")).toEqual([
      "This is the first sentence.",
      "And this is the second one",
    ]);
  });
});

describe("forSpeech", () => {
  it("strips markdown, brackets and symbols a synthesizer reads badly", () => {
    expect(forSpeech("**Great** answer! At [your company] you led _Impact & ownership_.")).toBe(
      "Great answer! At your company you led Impact and ownership.",
    );
    expect(forSpeech("- first\n- second")).toBe("first second");
  });
});

describe("matchCommand", () => {
  it("recognises short spoken commands, with filler and politeness", () => {
    expect(matchCommand("Repeat the question.")).toBe("repeat");
    expect(matchCommand("um, could you repeat that please?")).toBe("repeat");
    expect(matchCommand("Slower")).toBe("slower");
    expect(matchCommand("speed up")).toBe("faster");
    expect(matchCommand("Skip this question")).toBe("skip");
    expect(matchCommand("End the interview.")).toBe("end");
    expect(matchCommand("Help")).toBe("help");
  });

  it("never hijacks a real answer that merely contains command words", () => {
    expect(matchCommand("I had to repeat the experiment three times to get clean data")).toBeNull();
    expect(matchCommand("We decided to skip the rewrite and refactor instead")).toBeNull();
    expect(matchCommand("")).toBeNull();
  });
});

describe("extractRole", () => {
  it("pulls the role out of a natural sentence", () => {
    expect(extractRole("I'm practicing for a junior data analyst role.")).toBe("Junior data analyst");
    expect(extractRole("Um, product manager")).toBe("Product manager");
    expect(extractRole("I am applying for the frontend engineer position")).toBe("Frontend engineer");
    expect(extractRole("   ")).toBe("");
  });
});

describe("describeSetup", () => {
  it("reads the setup as a natural phrase", () => {
    expect(describeSetup({ role: "Software Engineer", level: "mid", kind: "mixed", questions: 5 })).toBe(
      "a 5-question mixed interview for a mid-level Software Engineer",
    );
    expect(describeSetup({ role: "Analyst", level: "intern", kind: "behavioral", questions: 3 })).toBe(
      "a 3-question behavioral interview for an intern Analyst",
    );
  });
});

describe("reportSections", () => {
  const report = {
    overallScore: 7,
    headline: "Strong start.",
    spokenSummary: "You scored seven out of ten.",
    progressNote: "",
    competencies: [{ name: "Impact & ownership", score: 2, evidence: "Rarely quantified results" }],
    perQuestion: [{ question: "Tell me about a project", score: 3, comment: "Vague outcome" }],
    strengths: ["Clear communication"],
    improvements: ["Quantify outcomes", "Use STAR"],
    nextFocus: ["quantify impact", "STAR structure"],
    rewrite: { question: "Tell me about a project", improvedAnswer: "At [your company] I led..." },
  };

  it("produces listenable sections in a fixed order", () => {
    const sections = reportSections(report);
    expect(sections.map((s) => s.id)).toEqual([
      "summary",
      "skills",
      "strengths",
      "improvements",
      "questions",
      "rewrite",
      "focus",
    ]);
    expect(sections[0].text).toBe("You scored seven out of ten.");
    expect(sections[1].text).toBe("Impact & ownership: 2 out of 5. Rarely quantified results.");
    expect(sections[3].text).toBe("First, Quantify outcomes. Second, Use STAR.");
    expect(sections[6].text).toBe("Next time, Coach will help you practice quantify impact and STAR structure.");
  });

  it("falls back to a generated summary for older reports and skips empty sections", () => {
    const sections = reportSections({ ...report, spokenSummary: "", perQuestion: [], rewrite: { question: "", improvedAnswer: "" } });
    expect(sections[0].text).toBe("You scored 7 out of 10. Strong start.");
    expect(sections.map((s) => s.id)).not.toContain("questions");
    expect(sections.map((s) => s.id)).not.toContain("rewrite");
  });
});

describe("helpText", () => {
  it("is specific to where the user is", () => {
    expect(helpText({ active: true, pending: false, hasReport: false })).toContain("Press Space to start recording");
    expect(helpText({ active: true, pending: true, hasReport: false })).toContain("Press Enter to send");
    expect(helpText({ active: false, pending: false, hasReport: true })).toContain("Press F to hear your latest feedback");
    expect(helpText({ active: false, pending: false, hasReport: false })).not.toContain("Press F");
  });
});

describe("wav", () => {
  it("encodes a valid 16-bit mono PCM WAV header and clamps samples", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 2, -2]);
    const view = new DataView(encodeWav(samples, 16000));
    const ascii = (o: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(o + i)));
    expect(ascii(0)).toBe("RIFF");
    expect(ascii(8)).toBe("WAVE");
    expect(ascii(36)).toBe("data");
    expect(view.byteLength).toBe(44 + samples.length * 2);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getInt16(44 + 3 * 2, true)).toBe(0x7fff); // clamped +2 -> max
    expect(view.getInt16(44 + 4 * 2, true)).toBe(-0x8000); // clamped -2 -> min
  });

  it("measures loudness", () => {
    expect(rms(new Float32Array(100))).toBe(0);
    expect(rms(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
    expect(rms(new Float32Array())).toBe(0);
  });

  it("formats a recording clock", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(75.9)).toBe("1:15");
  });
});

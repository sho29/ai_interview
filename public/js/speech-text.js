// Text helpers for the voice interface. Pure functions (no DOM), unit-tested in test/client.test.ts.

export const LEVEL_LABEL = { intern: "intern", junior: "junior", mid: "mid-level", senior: "senior", staff: "staff" };
export const KIND_LABEL = { mixed: "mixed", behavioral: "behavioral", technical: "technical" };

const ABBREVIATION = /\b(?:mr|mrs|ms|dr|prof|sr|jr|vs|etc|e\.g|i\.e)\.$/i;
const MIN_SENTENCE = 12;

/**
 * Splits complete sentences off a streaming buffer so speech can start before the model
 * finishes. Returns the sentences ready to speak and the unfinished remainder.
 */
export function takeSentences(buffer) {
  const sentences = [];
  const boundary = /[.!?…]+["'”’)\]]*\s+/g;
  let last = 0;
  let match;
  while ((match = boundary.exec(buffer))) {
    const end = match.index + match[0].length;
    const candidate = buffer.slice(last, end).trim();
    const upToPunctuation = buffer.slice(last, match.index + 1).trim();
    if (candidate.length < MIN_SENTENCE || ABBREVIATION.test(upToPunctuation)) continue;
    sentences.push(candidate);
    last = end;
  }
  return { sentences, rest: buffer.slice(last) };
}

/** Splits finished text into sentence-sized utterances (Chrome cuts off very long ones). */
export function splitForSpeech(text) {
  const { sentences, rest } = takeSentences(`${text} `);
  return [...sentences, rest.trim()].filter(Boolean);
}

/** Removes things a speech synthesizer would read badly (markdown, brackets, symbols). */
export function forSpeech(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*[-•*]\s+/gm, "")
    .replace(/[*_#`>~]+/g, "")
    .replace(/\[([^\]]+)\]/g, "$1")
    .replace(/\s&\s/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
}

const COMMANDS = {
  repeat: [
    "repeat",
    "repeat that",
    "repeat the question",
    "repeat question",
    "say that again",
    "can you repeat that",
    "could you repeat that",
    "can you repeat the question",
    "could you repeat the question",
    "what was the question",
    "pardon",
  ],
  slower: ["slower", "slow down", "speak slower", "talk slower", "speak more slowly"],
  faster: ["faster", "speed up", "speak faster", "talk faster"],
  skip: ["skip", "skip this question", "skip this one", "skip question", "next question", "pass"],
  end: ["end interview", "end the interview", "finish the interview", "stop the interview", "end the interview now"],
  help: ["help", "what can i say", "what are my options"],
};

/**
 * Recognises short spoken commands ("repeat the question", "slower", "skip"...).
 * Only exact phrases match, so real answers that merely contain these words are never hijacked.
 */
export function matchCommand(transcript) {
  const norm = String(transcript ?? "")
    .toLowerCase()
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:(?:um+|uh+|okay|ok|so|hey|coach)\s+)+/, "")
    .replace(/\s+please$/, "")
    .replace(/^please\s+/, "");
  for (const [command, phrases] of Object.entries(COMMANDS)) {
    if (phrases.includes(norm)) return command;
  }
  return null;
}

/** "I'm practicing for a junior data analyst role." -> "Junior data analyst" */
export function extractRole(transcript) {
  let role = String(transcript ?? "")
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:(?:um+|uh+|so|okay|ok)[,\s]+)+/i, "")
    .replace(/^(?:i'?m|i am)\s+(?:practicing|practising|preparing|applying|interviewing)\s+(?:for|to be)\s+/i, "")
    .replace(/^(?:i want to practice|let's practice|let's do|practice)\s+(?:for\s+)?/i, "")
    .replace(/^(?:an?|the)\s+/i, "")
    .replace(/\s+(?:role|position|job|interview)$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return role ? role.charAt(0).toUpperCase() + role.slice(1) : "";
}

/** "a 5-question mixed interview for a mid-level Software Engineer" */
export function describeSetup(config) {
  const level = LEVEL_LABEL[config.level] ?? config.level;
  const kind = KIND_LABEL[config.kind] ?? config.kind;
  return `a ${config.questions}-question ${kind} interview for ${article(level)} ${level} ${config.role}`;
}

/** Splits a report into short sections that can be listened to one at a time. */
export function reportSections(report) {
  const sections = [];
  const summary =
    report.spokenSummary ||
    [`You scored ${report.overallScore} out of 10.`, report.headline, report.progressNote].filter(Boolean).join(" ");
  sections.push({ id: "summary", title: "Summary", text: summary });

  if (report.competencies?.length) {
    sections.push({
      id: "skills",
      title: "Skill scores",
      text: report.competencies.map((c) => `${c.name}: ${c.score} out of 5. ${sentence(c.evidence)}`).join(" "),
    });
  }
  if (report.strengths?.length) {
    sections.push({ id: "strengths", title: "What went well", text: spokenList(report.strengths) });
  }
  if (report.improvements?.length) {
    sections.push({ id: "improvements", title: "What to improve", text: spokenList(report.improvements) });
  }
  if (report.perQuestion?.length) {
    sections.push({
      id: "questions",
      title: "Question by question",
      text: report.perQuestion
        .map((q, i) => `Question ${i + 1}, ${q.question}: ${q.score} out of 5. ${sentence(q.comment)}`)
        .join(" "),
    });
  }
  if (report.rewrite?.improvedAnswer) {
    sections.push({
      id: "rewrite",
      title: "A stronger answer",
      text: `For the question, ${sentence(report.rewrite.question)} You could say: ${report.rewrite.improvedAnswer}`,
    });
  }
  if (report.nextFocus?.length) {
    sections.push({
      id: "focus",
      title: "Next time",
      text: `Next time, Coach will help you practice ${joinWords(report.nextFocus)}.`,
    });
  }
  return sections;
}

export function helpText({ active, pending, hasReport }) {
  if (active) {
    return [
      pending
        ? "Press Enter to send your answer, Space to add more, or R to record it again."
        : "Press Space to start recording your answer, and Space again when you're done. I'll read it back before sending.",
      "Press Q to hear the question again, S to stop me talking, and the left or right square bracket keys, or minus and equals, to make me slower or faster.",
      "Press E twice to end the interview and get feedback.",
      "You can also just say: repeat the question, slower, faster, skip, or end the interview.",
      "To type instead, Tab to the answer box. Press Escape to leave it.",
    ].join(" ");
  }
  return [
    "Press Enter to start an interview.",
    "Press V to say the role you're practicing for, L to change the level, T to change the interview type, or a number from 3 to 8 to set how many questions.",
    hasReport ? "Press F to hear your latest feedback, then N and P to move between sections." : "",
    "Press S to stop me talking, and the square bracket keys, or minus and equals, to change my speed.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function spokenList(items) {
  const ordinals = ["First", "Second", "Third", "Fourth", "Fifth"];
  return items.map((t, i) => `${ordinals[i] ?? "Also"}, ${sentence(t)}`).join(" ");
}

function joinWords(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function sentence(text) {
  const t = String(text ?? "").trim();
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function article(word) {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

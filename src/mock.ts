// Canned LLM behaviour for `npm run dev:mock`, so the UI, Durable Object and Workflow can be
// exercised end to end without calling Workers AI. Never used when MOCK_AI is not "true".

import type { LlmMessage } from "./prompts";

const QUESTIONS = [
  "Thanks for joining me today. To start, can you walk me through a recent project you're proud of and the part you personally owned?",
  "Got it, thank you. Tell me about a time you disagreed with a teammate on a technical decision. How did you handle it?",
  "Thanks for sharing that. How would you design a URL shortener that needs to handle a sudden spike in traffic?",
  "Makes sense. Describe a bug that took you a long time to track down. What was your debugging process?",
  "Thank you. What's something you learned recently, and how did you apply it?",
  "Appreciated. How do you decide when a piece of work is good enough to ship?",
  "Thanks. Tell me about a time you had to deliver with unclear requirements.",
  "Last one: why are you interested in this role, and what would you want to learn in your first three months?",
];

export async function* mockStream(messages: LlmMessage[]): AsyncGenerator<string> {
  const asked = messages.filter((m) => m.role === "assistant").length;
  const text = QUESTIONS[Math.min(asked, QUESTIONS.length - 1)];
  for (const word of text.split(/(?<= )/)) {
    await new Promise((r) => setTimeout(r, 25));
    yield word;
  }
}

export const MOCK_TRANSCRIPT =
  "In my last project I built the backend for a student planning app, and I cut page load time from three seconds to about six hundred milliseconds by adding caching.";

export function mockJson(schema: object): unknown {
  const props = (schema as { properties?: Record<string, unknown> }).properties ?? {};
  if ("overall_score" in props) {
    return {
      overall_score: 6,
      competencies: [
        { name: "Communication", score: 4, evidence: "Answers were clear and easy to follow." },
        { name: "Structure", score: 3, evidence: "Most answers had a beginning, middle and end." },
        { name: "Role knowledge", score: 3, evidence: "Showed working knowledge of the fundamentals." },
        { name: "Problem solving", score: 3, evidence: "Talked through trade-offs at a high level." },
        { name: "Impact & ownership", score: 2, evidence: "Rarely quantified the result of their work." },
      ],
      per_question: [
        { question: "Walk through a recent project you owned", score: 3, comment: "Good context, but the outcome was vague." },
        { question: "Disagreement with a teammate", score: 4, comment: "Clear, collaborative resolution." },
      ],
    };
  }
  return {
    headline: "A solid, well-communicated interview. Sharpen the impact in your stories to stand out.",
    spoken_summary:
      "You scored six out of ten. Your strongest moment was the disagreement story: you stayed calm, proposed a small experiment, and let the data decide. The one thing to work on is impact. You explain what you did clearly, but you rarely say what changed because of it. Next time, end each story with a result and a number, like how much faster, how many users, or how much time you saved. You're closer than you think. Keep practicing.",
    progress_note: "",
    strengths: ["Clear, friendly communication", "Collaborative approach to disagreements"],
    improvements: [
      "Quantify outcomes with numbers (latency, users, revenue, time saved).",
      "Use the STAR structure so the result is never left implicit.",
      "Name the trade-offs you rejected, not only the option you chose.",
    ],
    next_focus: ["quantify impact", "STAR structure"],
    rewrite: {
      question: "Walk through a recent project you owned",
      improved_answer:
        "At [your company] I led the backend for our student planning app. Pages took three seconds to load at peak, and students were giving up. I profiled the slowest requests, added a caching layer, and rolled it out with [the teammates involved]. Load time dropped to about six hundred milliseconds, and [the result you measured, like daily active users] went up.",
    },
  };
}

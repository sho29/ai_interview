// Shared types for the Worker, the Durable Object, the Workflow and the WebSocket protocol.

export const LEVELS = ["intern", "junior", "mid", "senior", "staff"] as const;
export const KINDS = ["behavioral", "technical", "mixed"] as const;

export const VOICE_OUTPUTS = ["voice", "screenreader", "off"] as const;

export type Level = (typeof LEVELS)[number];
export type VoiceOutput = (typeof VOICE_OUTPUTS)[number];

/** Voice & accessibility settings, remembered in the user's Durable Object. */
export interface Preferences {
  /** "voice": built-in speech synthesis; "screenreader": announce via ARIA live regions; "off": silent. */
  voiceOutput: VoiceOutput;
  /** Speech rate, 0.5-2.5. */
  rate: number;
  /** Preferred speech-synthesis voice name ("" = system default). */
  voiceName: string;
  /** Read the transcribed answer back before sending it. */
  confirmBeforeSend: boolean;
  /** Short audio cues for listening / your turn / report ready. */
  sounds: boolean;
}
export type InterviewKind = (typeof KINDS)[number];

export interface InterviewConfig {
  role: string;
  level: Level;
  kind: InterviewKind;
  /** Number of interviewer turns (questions, including follow-ups). */
  questions: number;
  /** Optional pasted job description used to tailor questions. */
  jobDescription: string;
}

export type InterviewStatus = "active" | "grading" | "graded" | "failed" | "abandoned";

export interface ChatMessage {
  id: number;
  interviewId: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
}

export interface CompetencyScore {
  name: string;
  /** 1-5, where 3 means "meets the bar for this level". */
  score: number;
  evidence: string;
}

export interface QuestionScore {
  question: string;
  score: number;
  comment: string;
}

export interface Grading {
  overallScore: number; // 1-10
  competencies: CompetencyScore[];
  perQuestion: QuestionScore[];
}

export interface Coaching {
  headline: string;
  /** 80-130 words written to be read aloud. */
  spokenSummary: string;
  progressNote: string;
  strengths: string[];
  improvements: string[];
  nextFocus: string[];
  rewrite: { question: string; improvedAnswer: string };
}

export interface Report extends Grading, Coaching {
  createdAt: number;
}

export interface InterviewSummary {
  id: string;
  config: InterviewConfig;
  status: InterviewStatus;
  startedAt: number;
  endedAt: number | null;
  questionsAsked: number;
  answers: number;
  gradingStage: string | null;
  score: number | null;
  report: Report | null;
}

export interface MemorySnapshot {
  focusAreas: string[];
  interviewsCompleted: number;
  averageScore: number | null;
}

export interface StateSnapshot {
  memory: MemorySnapshot;
  interviews: InterviewSummary[];
  current: { interview: InterviewSummary; messages: ChatMessage[] } | null;
  generating: boolean;
  prefs: Preferences;
  /** Setup of the most recent interview, so it can be restarted hands-free. */
  lastConfig: InterviewConfig | null;
}

/** Everything the grading Workflow needs, loaded from the Durable Object in one step. */
export interface TranscriptBundle {
  config: InterviewConfig;
  messages: Array<Pick<ChatMessage, "role" | "content">>;
  priorFocusAreas: string[];
}

// ---- WebSocket protocol -------------------------------------------------------------

export type ClientMessage =
  | { type: "start"; config: Partial<InterviewConfig> }
  | { type: "answer"; text: string }
  | { type: "retry" } // regenerate the interviewer's turn after an LLM error
  | { type: "end" } // finish now and grade what we have
  | { type: "regrade"; interviewId: string }
  | { type: "view"; interviewId: string }
  | { type: "prefs"; prefs: Partial<Preferences> }
  | { type: "forget" };

export type ServerMessage =
  | { type: "state"; state: StateSnapshot }
  | { type: "message"; message: ChatMessage }
  | { type: "stream_start"; interviewId: string; streamId: string }
  | { type: "token"; streamId: string; delta: string }
  | { type: "stream_end"; streamId: string; message: ChatMessage | null }
  | { type: "grading"; interviewId: string; stage: string }
  | { type: "transcript"; interviewId: string; messages: ChatMessage[] }
  | { type: "error"; error: string };

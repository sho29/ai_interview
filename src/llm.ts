// Thin wrapper around Workers AI (Llama 3.3 70B). All LLM traffic goes through here,
// which also makes it easy to swap in canned replies with MOCK_AI=true for offline dev.

import { mockJson, mockStream } from "./mock";
import { extractJson, type LlmMessage } from "./prompts";
import { parseSSE } from "./sse";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export interface LlmEnv {
  /** Absent only in the `mock` wrangler environment. */
  AI?: Ai;
  MOCK_AI?: string;
}

interface Options {
  maxTokens?: number;
  temperature?: number;
}

type TextGenOutput = { response?: unknown };

export function isMock(env: LlmEnv): boolean {
  return env.MOCK_AI === "true";
}

export function ai(env: LlmEnv): Ai {
  if (!env.AI) throw new Error("Workers AI binding `AI` is not configured");
  return env.AI;
}

/** Streams the assistant reply as text deltas. */
export async function* streamChat(
  env: LlmEnv,
  messages: LlmMessage[],
  opts: Options = {},
): AsyncGenerator<string> {
  if (isMock(env)) {
    yield* mockStream(messages);
    return;
  }
  const stream = (await ai(env).run(MODEL, {
    messages,
    stream: true,
    max_tokens: opts.maxTokens ?? 400,
    temperature: opts.temperature ?? 0.7,
  })) as unknown as ReadableStream<Uint8Array>;
  yield* parseSSE(stream);
}

/**
 * Returns a parsed JSON object. Uses Workers AI JSON mode (response_format json_schema);
 * if that is rejected, falls back to a plain completion and extracts the JSON by hand.
 * Callers must still validate the shape (see normalizeGrading / normalizeCoaching).
 */
export async function chatJson(
  env: LlmEnv,
  messages: LlmMessage[],
  schema: object,
  opts: Options = {},
): Promise<unknown> {
  if (isMock(env)) return mockJson(schema);

  const base = {
    messages,
    max_tokens: opts.maxTokens ?? 1500,
    temperature: opts.temperature ?? 0.2,
  };

  try {
    const out = (await ai(env).run(MODEL, {
      ...base,
      response_format: { type: "json_schema", json_schema: schema },
    } as never)) as TextGenOutput;
    return typeof out.response === "string" ? extractJson(out.response) : out.response;
  } catch (err) {
    console.warn("JSON mode failed, retrying with plain completion", err);
    const out = (await ai(env).run(MODEL, {
      ...base,
      messages: [
        ...messages,
        { role: "user", content: "Reply with only the JSON object, no prose and no code fences." },
      ],
    })) as TextGenOutput;
    return extractJson(String(out.response ?? ""));
  }
}

// Speech-to-text with Whisper on Workers AI.
//
// The browser records the answer, converts it to 16 kHz mono WAV (the format Whisper is trained
// on, and the same in every browser), and POSTs it to /api/transcribe. Doing this server-side
// instead of with the browser's built-in recognition gives every user the same accuracy.

import { ai, isMock, type LlmEnv } from "./llm";
import { MOCK_TRANSCRIPT } from "./mock";

export const STT_MODEL = "@cf/openai/whisper-large-v3-turbo";
const STT_FALLBACK_MODEL = "@cf/openai/whisper";

/** ~4 minutes of 16 kHz mono 16-bit WAV. The client stops recording at 3 minutes. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export async function transcribe(env: LlmEnv, audio: Uint8Array): Promise<string> {
  if (isMock(env)) return MOCK_TRANSCRIPT;
  try {
    const out = (await ai(env).run(STT_MODEL, { audio: toBase64(audio) } as never)) as { text?: unknown };
    return cleanTranscript(out.text);
  } catch (err) {
    console.warn(`${STT_MODEL} failed, retrying with ${STT_FALLBACK_MODEL}`, err);
    const out = (await ai(env).run(STT_FALLBACK_MODEL, { audio: Array.from(audio) } as never)) as {
      text?: unknown;
    };
    return cleanTranscript(out.text);
  }
}

export function cleanTranscript(text: unknown): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/** Base64 without blowing the call stack on multi-megabyte inputs. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

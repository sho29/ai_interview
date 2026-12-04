// Worker entry point: routes /api/* to the user's Durable Object; static assets (the chat UI)
// are served by Workers Static Assets before this code runs.

import { MODEL, isMock } from "./llm";
import { MAX_AUDIO_BYTES, STT_MODEL, transcribe } from "./speech";

export { CoachAgent } from "./agent";
export { FeedbackWorkflow } from "./workflow";

// Anonymous per-browser id generated client-side (crypto.randomUUID()).
const USER_ID = /^[A-Za-z0-9-]{8,64}$/;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, model: MODEL, speechToText: STT_MODEL, mock: isMock(env) });
    }

    // Voice answers: 16 kHz mono WAV in, text out (Whisper on Workers AI).
    if (url.pathname === "/api/transcribe") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (!(request.headers.get("Content-Type") ?? "").startsWith("audio/")) {
        return Response.json({ error: "Send audio (audio/wav)" }, { status: 415 });
      }
      if (Number(request.headers.get("Content-Length") ?? 0) > MAX_AUDIO_BYTES) {
        return Response.json({ error: "Recording is too long" }, { status: 413 });
      }
      const audio = new Uint8Array(await request.arrayBuffer());
      if (audio.byteLength === 0) return Response.json({ error: "Empty recording" }, { status: 400 });
      if (audio.byteLength > MAX_AUDIO_BYTES) {
        return Response.json({ error: "Recording is too long" }, { status: 413 });
      }
      try {
        return Response.json({ text: await transcribe(env, audio) });
      } catch (err) {
        console.error("Transcription failed", err);
        return Response.json({ error: "Transcription failed" }, { status: 502 });
      }
    }

    const match = url.pathname.match(/^\/api\/users\/([^/]+)\/(ws|state)$/);
    if (match) {
      const [, userId, action] = match;
      if (!USER_ID.test(userId)) return Response.json({ error: "Invalid user id" }, { status: 400 });
      const stub = env.COACH.get(env.COACH.idFromName(userId));

      if (action === "ws") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return Response.json({ error: "Expected a WebSocket upgrade" }, { status: 426 });
        }
        const headers = new Headers(request.headers);
        headers.set("X-User-Id", userId);
        return stub.fetch(new Request(request, { headers }));
      }
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(await stub.getState());
    }

    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

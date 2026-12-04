# cf_ai_interview_coach

**A voice-first mock-interview coach, designed for blind and low-vision job seekers**, and for anyone who wants to practice interviews out loud. It runs entirely on Cloudflare.

Coach (Llama 3.3 on Workers AI) reads each question aloud. You answer by speaking, and Whisper on Workers AI transcribes you. Coach reads your answer back so you know it heard you correctly, then moves on. When the interview ends, a **Cloudflare Workflow** grades it and you **hear** your feedback, section by section. Coach **remembers** your weak spots, voice settings and last setup, so the next session picks up where you left off.

**Design test: can you finish an interview and hear your feedback with your monitor turned off?** Every step works by keyboard and voice, and everything Coach shows, it also says.

> **Live demo:** _add your `*.workers.dev` URL here after `npm run deploy`_

## How it meets the assignment

| Requirement | Implementation |
| --- | --- |
| **LLM** | **Llama 3.3 70B** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) runs the interview, streaming turns that are prompted to be written for the ear, and grades it in JSON mode. **Whisper** (`@cf/openai/whisper-large-v3-turbo`) turns spoken answers into text. Both run on Workers AI. |
| **Workflow / coordination** | A **Durable Object** (`CoachAgent`) coordinates each user's live session over WebSocket. A **Workflow** (`FeedbackWorkflow`) grades a finished interview in 4 durable steps, each with its own retries, and produces a summary written to be heard. |
| **User input (voice)** | Voice is the main way in: record → 16 kHz WAV → `/api/transcribe` → Whisper → read-back → send. Typing is also supported, the chat UI is served by **Workers Static Assets**, and spoken commands work too ("repeat the question", "slower", "skip"). |
| **Memory / state** | **SQLite in the Durable Object** holds transcripts, reports, long-term **focus areas** (fed into the next interview's prompt), **voice and accessibility settings** (speed, voice, screen-reader mode), and the **last interview setup**, so you can press Enter to go again. |

## A monitor-off interview

This is what the app actually says. I captured it from a run driven entirely by key presses, with no mouse and no screen:

| You press | Coach says |
| --- | --- |
| *any key* | "Welcome to Interview Coach. Press Enter to start a 5-question mixed interview for a mid-level Software Engineer. Press V to say a different role, or H to hear all the options." |
| `3`, `Enter` | "3 questions." … "Starting a 3-question mixed interview for a senior Software Engineer." "Thanks for joining me today. To start, can you walk me through a recent project you're proud of…?" *(chime: your turn)* |
| `Space`, *speak*, `Space` | *(beep)* … *(beep)* "I heard: In my last project I built the backend for a student planning app… Press Enter to send, Space to add more, or R to record again." |
| `Enter` | "Got it, thank you. Tell me about a time you disagreed with a teammate on a technical decision. How did you handle it?" |
| `Q` / `[` / `H` | Repeats the question / "Speed 0.9." / help for the current step |
| *…last answer…* | "Thanks, that's the end of the interview. I'm grading your answers now." *(three-note chime)* "Your feedback is ready. Summary. You scored six out of ten. Your strongest moment was…" "Press N to hear the details, starting with skill scores." |
| `N` / `P` | Skill scores → what went well → what to improve → question by question → a stronger answer → next time |

## Accessibility design

- **Read-back before sending.** A sighted user glances at the transcript; a blind user can't. So Coach reads back what Whisper heard: Enter sends it, Space adds more, R re-records. You can turn this off in settings.
- **Works with screen readers, not against them.** "My screen reader" mode sends everything to ARIA live regions, so VoiceOver, NVDA or JAWS speak in the user's own voice and speed, and the built-in voice stays silent. The transcript is a labelled log, controls have names, and focus moves to the Talk button when it's your turn and to the report when feedback arrives.
- **Keyboard for everything.** Space talk/stop · Enter send/start · R re-record · Q repeat · S/Esc stop talking · `[` `]` (or `-` `=`) speed · E E end · F/N/P feedback · H context-aware help · V/L/T/3–8 set up hands-free. The first key press turns on voice, because browsers block audio until a gesture, and the "turn on voice" button has focus when the page loads.
- **Written for the ear.** The interviewer prompt bans lists, markdown, symbols and visual references, and asks for short turns. Replies are spoken sentence by sentence as they stream in, so there's no long silence. Text is cleaned before speaking (`&` → "and", no brackets or asterisks).
- **Transcription-tolerant.** The interviewer and grader are told that answers are speech-to-text, so misheard words and filler ("um", "like") aren't penalized. If something is genuinely unclear, Coach asks.
- **A report you can listen to.** Score rings and bars are drawn but hidden from screen readers. The report is also a set of spoken sections you can step through, and the Workflow writes a spoken summary for it.
- **Sound cues** for listening, stopped, your turn and feedback ready. **Strong focus rings**, `prefers-reduced-motion` support, and no information conveyed by color alone.
- **Silence guard.** Near-silent recordings are never sent to Whisper (it tends to invent text for silence). Coach says "I didn't catch anything" instead.

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>voice + keyboard UI (public/)"] <-- "WebSocket: answers, streamed tokens, state" --> W["Worker<br/>src/index.ts"]
  B -- "POST /api/transcribe (16 kHz WAV)" --> W
  W -- "Whisper" --> AI[("Workers AI<br/>Llama 3.3 70B · Whisper")]
  W -- "idFromName(userId)" --> DO["CoachAgent Durable Object<br/>SQLite: interviews · messages · reports · memory · prefs"]
  DO -- "stream: true" --> AI
  DO -- "FEEDBACK_WORKFLOW.create()" --> WF["FeedbackWorkflow"]
  WF -- "JSON mode" --> AI
  WF -- "RPC: getTranscript · setGradingStage · saveReport" --> DO
```

### Voice pipeline

1. **Record.** `MediaRecorder` captures the mic (echo cancellation and noise suppression on). On stop, the clip is decoded and resampled to 16 kHz mono with an `OfflineAudioContext`, then encoded as WAV ([public/js/recorder.js](public/js/recorder.js)). Every browser sends the server the same format, and it's what Whisper expects.
2. **Transcribe.** The Worker sends the WAV to Whisper large-v3-turbo, falling back to the base Whisper model ([src/speech.ts](src/speech.ts)).
3. **Confirm.** Coach reads the text back. Short utterances that exactly match a command ("repeat the question", "skip") run the command instead of being sent as an answer.
4. **Respond.** The Durable Object streams Llama's reply over the WebSocket, and the browser speaks each sentence as soon as it's complete ([public/js/voice.js](public/js/voice.js)).

### Grading (Workflow)

```
load transcript ──► score answers (LLM, JSON) ──► write coaching + spoken summary (LLM, JSON) ──► save report
                         retries: 3, exponential backoff, 3 min timeout per LLM step
```

Step results are persisted, so a failure in step 3 never re-runs (or re-bills) step 2. Each step pushes its progress to the Durable Object, which relays it to the browser. LLM output is validated and normalized before it's stored. If every retry fails, the user hears that grading failed and can retry it.

## Running it

Requires Node.js 20+.

```bash
npm install
```

### Option A: offline mock mode (no Cloudflare account needed)

Canned LLM replies and a canned transcription, but the real Durable Object, SQLite, WebSockets, local Workflows engine, recording pipeline, speech and keyboard flow.

```bash
npm run dev:mock
```

Open http://localhost:8787 and press any key. Wrangler warns that `ai` isn't defined in the `mock` environment; that's intentional, so it doesn't need a login.

### Option B: real Llama 3.3 + Whisper

Workers AI always runs remotely, even in `wrangler dev`, so you need a (free) Cloudflare account. Usage counts against your Workers AI allowance. On a new account, register a `workers.dev` subdomain first (dashboard → **Workers & Pages**); otherwise `wrangler dev` can't open its remote connection.

```bash
npx wrangler login
```

```bash
npm run dev
```

### Deploy

From your machine:

```bash
npm run deploy
```

Or from GitHub with **Workers Builds**: in the Cloudflare dashboard, go to **Workers & Pages → Create → Import a repository** and pick this repo. Keep the Worker name `cf-ai-interview-coach`, because it must match `name` in `wrangler.jsonc`. The default deploy command, `npx wrangler deploy`, is all it needs. Every push to `main` then redeploys.

### Try the monitor-off test yourself

1. Open the app and allow microphone access when the browser asks. That first permission prompt is visual; a screen reader can answer it, and the browser remembers it afterwards.
2. Close your eyes, or turn on VoiceOver with Cmd+F5 and choose "My screen reader" under Voice & accessibility.
3. Press any key, then follow what Coach says. Press H whenever you're unsure.

### Tests

```bash
npm test
```

```bash
npm run typecheck
```

41 unit tests cover:
- input validation and prompt construction, including the speech rules and memory injection
- LLM-output normalization and preference merging
- the Workers AI SSE parser and Whisper helpers
- the browser-side voice logic: sentence splitting for streamed speech, speech cleanup, voice-command matching (including not hijacking real answers), role extraction, spoken report sections, context-aware help, and WAV encoding

## Project structure

```
src/
  index.ts       Worker entry: /api/transcribe, routes /api/users/:id/* to the user's Durable Object
  agent.ts       CoachAgent Durable Object: SQLite schema, WebSocket protocol, interview flow, prefs, RPC for the Workflow
  workflow.ts    FeedbackWorkflow: durable multi-step grading
  speech.ts      Whisper speech-to-text (with fallback model)
  llm.ts         Llama 3.3 wrapper: streaming chat, JSON mode with fallback, mock switch
  prompts.ts     Prompts (written for the ear), JSON schemas, validation, normalization, preferences
  sse.ts         Parser for Workers AI server-sent-event streams
  mock.ts        Canned replies for `npm run dev:mock`
  types.ts       Shared types + WebSocket protocol
public/
  index.html     Page structure, ARIA live regions, settings, shortcuts
  app.js         Turn cycle, keyboard shortcuts, spoken report, WebSocket client
  js/recorder.js Mic → 16 kHz mono WAV
  js/voice.js    Speech output (built-in voice / screen reader / off) and sound cues
  js/speech-text.js  Pure text logic: sentence streaming, commands, report sections, help
  js/wav.js      WAV encoding and loudness
test/            Vitest unit tests (server and browser logic)
```

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | `{ ok, model, speechToText, mock }` |
| `POST /api/transcribe` | Body: `audio/wav` (≤ 8 MB). Returns `{ text }` |
| `GET /api/users/:id/ws` | WebSocket to the user's coach |
| `GET /api/users/:id/state` | JSON snapshot: memory, prefs, last setup, history, reports, current transcript |

WebSocket messages (`src/types.ts`):

- **Client → server:** `start` · `answer` · `retry` · `end` · `regrade` · `view` · `prefs` · `forget`
- **Server → client:** `state` · `message` · `stream_start` / `token` / `stream_end` · `grading` · `transcript` · `error`

## Design notes

- **Speech-to-text runs on the server (Whisper), not in the browser.** Browser speech recognition differs between browsers and doesn't exist in some. Whisper on Workers AI gives everyone the same accuracy.
- **Speech output uses the browser's voices.** They're instant, offline, and use the voices and speeds the user already chose in their OS. Many blind users listen at very high speeds. A Workers AI text-to-speech model would add network latency to every sentence.
- **One Durable Object per user.** It's consistent state with no external database, open tabs stay in sync, and preferences follow the user.
- **A Workflow for grading.** It's two slow LLM calls that can fail independently. Durable steps keep the voice session responsive and never repeat finished work.
- **Built directly on the platform primitives** (`DurableObject`, `WorkflowEntrypoint`, `env.AI`) rather than the Agents SDK, to show how the pieces fit together.
- **Prompt-injection hygiene.** Transcripts and job descriptions are wrapped in tags and labelled as data, model output is schema-validated, and the UI only uses `textContent`.

## Limitations and next steps

- **Not yet tested with blind or low-vision users.** I tested it with the keyboard only, a simulated microphone, and the screen-reader live regions. Sessions with real users, and with NVDA and JAWS on Windows, are the most important next step.
- The browser asks for microphone permission once, visually; a screen reader can answer it.
- Identity is an anonymous browser id with no authentication. A real deployment would add sign-in and key the Durable Object by user.
- Next: Cloudflare Realtime for hands-free turn-taking (voice-activity detection instead of Space), Workers AI text-to-speech as an option, and AI Gateway for caching and observability.

// Parses the server-sent-events stream Workers AI returns for `stream: true`
// into plain text deltas. Lines look like: data: {"response":"Hel"}  ...  data: [DONE]

const DONE = Symbol("done");

export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const delta = parseLine(line);
        if (delta === DONE) return;
        if (delta) yield delta;
      }
    }
    const tail = parseLine(buffer);
    if (tail && tail !== DONE) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function parseLine(rawLine: string): string | null | typeof DONE {
  const line = rawLine.trim();
  if (!line.startsWith("data:")) return null;
  const data = line.slice(5).trim();
  if (data === "[DONE]") return DONE;
  try {
    const payload = JSON.parse(data) as {
      response?: unknown;
      choices?: Array<{ delta?: { content?: unknown } }>;
    };
    // Workers AI native format, with an OpenAI-compatible fallback.
    const text = payload.response ?? payload.choices?.[0]?.delta?.content;
    return typeof text === "string" && text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

import { describe, expect, it } from "vitest";
import { parseSSE } from "../src/sse";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const d of parseSSE(stream)) out.push(d);
  return out;
}

describe("parseSSE", () => {
  it("yields Workers AI response deltas and stops at [DONE]", async () => {
    const out = await collect(
      streamOf([
        'data: {"response":"Hel"}\n\n',
        'data: {"response":"lo"}\n\n',
        "data: [DONE]\n\n",
        'data: {"response":"ignored"}\n\n',
      ]),
    );
    expect(out).toEqual(["Hel", "lo"]);
  });

  it("handles events split across chunks", async () => {
    const out = await collect(streamOf(['data: {"resp', 'onse":"A"}\n', '\ndata: {"response":"B"}\n\n']));
    expect(out).toEqual(["A", "B"]);
  });

  it("skips empty deltas, usage events and malformed lines", async () => {
    const out = await collect(
      streamOf([
        'data: {"response":""}\n\n',
        'data: {"response":"","usage":{"total_tokens":10}}\n\n',
        "data: {not json}\n\n",
        ": keep-alive comment\n\n",
        'data: {"response":"ok"}',
      ]),
    );
    expect(out).toEqual(["ok"]);
  });

  it("understands OpenAI-style deltas", async () => {
    const out = await collect(streamOf(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n']));
    expect(out).toEqual(["hi"]);
  });
});

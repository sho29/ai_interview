// Records a voice answer and returns it as 16 kHz mono WAV, ready for Whisper.
// MediaRecorder gives a different compressed format in every browser (webm/opus, mp4/aac);
// decoding and resampling here means the server always gets the same, simplest input.

import { encodeWav, rms } from "./wav.js";

const TARGET_RATE = 16000;

export function createRecorder({ maxSeconds = 180, onTick, onLimit } = {}) {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let startedAt = 0;
  let timer = null;

  async function start() {
    if (recorder) return;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.addEventListener("dataavailable", (e) => {
      if (e.data.size) chunks.push(e.data);
    });
    recorder.start(250);
    startedAt = performance.now();
    timer = setInterval(() => {
      const seconds = (performance.now() - startedAt) / 1000;
      onTick?.(seconds);
      if (seconds >= maxSeconds) onLimit?.();
    }, 250);
  }

  /** Stops recording. Resolves to { wav: Blob, seconds, level }. */
  function stop() {
    return new Promise((resolve, reject) => {
      if (!recorder) return reject(new Error("Not recording"));
      clearInterval(timer);
      const seconds = (performance.now() - startedAt) / 1000;
      const active = recorder;
      active.addEventListener(
        "stop",
        async () => {
          releaseMic();
          try {
            const blob = new Blob(chunks, { type: active.mimeType || "audio/webm" });
            const samples = await toMono16k(blob);
            resolve({
              wav: new Blob([encodeWav(samples, TARGET_RATE)], { type: "audio/wav" }),
              seconds,
              level: rms(samples),
            });
          } catch (err) {
            reject(err);
          }
        },
        { once: true },
      );
      recorder = null;
      active.stop();
    });
  }

  function cancel() {
    clearInterval(timer);
    if (recorder && recorder.state !== "inactive") recorder.stop();
    recorder = null;
    releaseMic();
  }

  function releaseMic() {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  return {
    start,
    stop,
    cancel,
    get recording() {
      return recorder !== null;
    },
    supported: !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder),
  };
}

async function toMono16k(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const length = Math.max(1, Math.ceil(decoded.duration * TARGET_RATE));
    // A 1-channel offline context down-mixes and resamples in one pass.
    const offline = new OfflineAudioContext(1, length, TARGET_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    ctx.close();
  }
}

// Everything the app says goes through here, routed by the user's "voice output" preference:
//   voice        -> built-in speech synthesis (queue of short utterances, adjustable rate/voice)
//   screenreader -> ARIA live regions, so VoiceOver/NVDA/JAWS speak it in the user's own voice
//   off          -> silent (visual only)
// Plus short sound cues ("listening", "your turn", "report ready") made with Web Audio.

import { forSpeech, splitForSpeech } from "./speech-text.js";

const CUES = {
  listen: [[660, 0, 0.09], [880, 0.1, 0.12]],
  stop: [[880, 0, 0.09], [600, 0.1, 0.12]],
  turn: [[988, 0, 0.16]],
  ready: [[523, 0, 0.12], [659, 0.13, 0.12], [784, 0.26, 0.22]],
  error: [[220, 0, 0.25]],
};

export function createVoice(getPrefs) {
  const synth = "speechSynthesis" in window ? window.speechSynthesis : null;
  const polite = document.getElementById("sr-polite");
  const assertive = document.getElementById("sr-assertive");
  let audioCtx = null;
  let queue = [];
  let current = null;
  let idleWaiters = [];

  /** Browsers only allow audio after a user gesture: call this from the first key press or click. */
  function unlock() {
    try {
      audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
      audioCtx.resume();
    } catch {
      /* no Web Audio */
    }
    if (synth) synth.speak(new SpeechSynthesisUtterance(""));
  }

  /** Speaks (or announces) text. Resolves when it has finished, so callers can wait before recording. */
  function say(text, { interrupt = false } = {}) {
    const clean = forSpeech(text);
    if (!clean) return Promise.resolve();
    const prefs = getPrefs();
    if (prefs.voiceOutput === "screenreader") {
      announce(clean, interrupt);
      // We can't know when the screen reader finishes; estimate so we don't record over it.
      return delay(Math.min(6000, 450 + wordCount(clean) * 110));
    }
    if (prefs.voiceOutput === "off" || !synth) return Promise.resolve();
    if (interrupt) stop();
    const parts = splitForSpeech(clean);
    return new Promise((resolve) => {
      parts.forEach((part, i) => queue.push({ text: part, resolve: i === parts.length - 1 ? resolve : noop }));
      // After cancel(), Chrome can drop an utterance queued in the same tick.
      if (interrupt) setTimeout(pump, 30);
      else pump();
    });
  }

  function pump() {
    if (current) return;
    const item = queue.shift();
    if (!item) return flushIdle();
    current = item;
    const prefs = getPrefs();
    const utterance = new SpeechSynthesisUtterance(item.text);
    utterance.rate = prefs.rate;
    const chosen = pickVoice(prefs.voiceName);
    if (chosen) {
      utterance.voice = chosen;
      utterance.lang = chosen.lang;
    }
    const done = () => {
      if (current !== item) return;
      clearTimeout(item.guard);
      current = null;
      item.resolve();
      pump();
    };
    utterance.onend = done;
    utterance.onerror = done;
    // Safety net: some engines occasionally never fire onend.
    item.guard = setTimeout(done, (wordCount(item.text) / (2.4 * prefs.rate)) * 1000 + 4000);
    item.utterance = utterance; // keep a reference so it isn't garbage-collected mid-speech
    synth.speak(utterance);
  }

  function stop() {
    const pending = queue;
    const playing = current;
    queue = [];
    current = null;
    if (playing) clearTimeout(playing.guard);
    synth?.cancel();
    pending.forEach((i) => i.resolve());
    playing?.resolve();
    flushIdle();
  }

  function speaking() {
    return current !== null || queue.length > 0;
  }

  function whenIdle() {
    return speaking() ? new Promise((r) => idleWaiters.push(r)) : Promise.resolve();
  }

  function flushIdle() {
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((r) => r());
  }

  function announce(text, urgent = false) {
    const region = urgent ? assertive : polite;
    if (!region) return;
    region.textContent = "";
    // Clearing first makes screen readers re-announce identical text.
    setTimeout(() => (region.textContent = text), 40);
  }

  function cue(name) {
    if (!getPrefs().sounds || !audioCtx) return;
    for (const [freq, start, dur] of CUES[name] ?? []) {
      const t0 = audioCtx.currentTime + start;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    }
  }

  function voices() {
    return synth ? synth.getVoices() : [];
  }

  function pickVoice(name) {
    if (!name) return null;
    return voices().find((v) => v.name === name) ?? null;
  }

  return { unlock, say, stop, speaking, whenIdle, announce, cue, voices, supported: !!synth };
}

function noop() {}

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

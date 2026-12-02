// Youth Console v8 (SO2R with two radios): the receive audio of this SolidSDR view through a small
// mixer, so the console can put radio 1 in the left ear and radio 2 in the right, match their
// levels and mute one while the other transmits. Until the console asks for anything the audio
// element plays as before (no Web Audio at all, so a normal session is unchanged).

export interface YcMix {
  /** Volume in dB (-40..+12); -Infinity or mute = silent. */
  gainDb?: number;
  /** -1 = left ear only, 0 = both, +1 = right ear only. */
  pan?: number;
  mute?: boolean;
}

type SinkElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

let element: HTMLAudioElement | undefined;
let stream: MediaStream | undefined;
let ctx: AudioContext | undefined;
/** Plays the mixer's output on the operator's output device (as SolidSDR's own element does). */
let out: SinkElement | undefined;
let source: MediaStreamAudioSourceNode | undefined;
let gain: GainNode | undefined;
let panner: StereoPannerNode | undefined;
let analyser: AnalyserNode | undefined;
let sink = "";
let want: Required<YcMix> = { gainDb: 0, pan: 0, mute: false };
let samples: Float32Array<ArrayBuffer> | undefined;
/** Why the mixer cannot be used in this view (the element then plays as before), "" = it can. */
let failed = "";
/** The mixer's output is confirmed on the chosen device (or none is chosen). */
let outOk = false;
/** Why the chosen device is not confirmed yet ("" = no problem seen). */
let sinkErr = "";
let triedGum = false;

// v8 (10-28): Firefox accepts setSinkId on our element but still plays a Web Audio stream on the
// PC default device, so with a chosen headset Firefox gets no mixer (volume and mute only, on
// SolidSDR's own element, which does reach the headset).
const FIREFOX = typeof navigator !== "undefined" && /Firefox\//.test(navigator.userAgent);
const FIREFOX_WHY = "Firefox plays the left/right mix only on the PC default device: use Chrome or Edge, or make the headset the Windows default";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const linear = (m: Required<YcMix>) => (m.mute || !Number.isFinite(m.gainDb) ? 0 : 10 ** (clamp(m.gainDb, -40, 12) / 20));

function teardown() {
  source?.disconnect();
  gain?.disconnect();
  panner?.disconnect();
  analyser?.disconnect();
  source = gain = panner = analyser = undefined;
  void ctx?.close().catch(() => {});
  ctx = undefined;
  if (out) {
    out.pause();
    out.srcObject = null;
    out = undefined;
  }
  if (element) {
    element.muted = false;
    element.volume = 1;
  }
}

/**
 * Who plays: our graph once the browser lets it run, the plain element until then. A mixer started
 * by the console (SO2R) has had no tap inside this view, so the browser may hold it back; the
 * operator then still hears the radio (volume and mute, no ears) instead of silence.
 */
function follow() {
  if (!element || !ctx) return;
  // v8 (10-28): our output counts only once it is confirmed on the operator's device; until then
  // SolidSDR's own element (already on the headset) keeps playing, never the PC's default speaker.
  const running = ctx.state === "running" && !!out && !out.paused && outOk;
  element.muted = running || want.mute;
  element.volume = running ? 1 : Math.min(1, linear({ ...want, mute: false }));
}

function build() {
  if (!element || !stream || ctx) return;
  try {
    // The chosen output device (headphones): AudioContext.destination is always the PC's default
    // device, so the mix goes to an element of its own with setSinkId, like SolidSDR's player.
    const o: SinkElement = new Audio();
    if (sink && sink !== "default" && !o.setSinkId) return fail("this browser cannot send the mixer to the chosen output device");
    if (sink && sink !== "default" && FIREFOX) return fail(FIREFOX_WHY);
    ctx = new AudioContext({ latencyHint: "interactive" });
    const dest = ctx.createMediaStreamDestination();
    o.srcObject = dest.stream;
    o.onpause = follow;
    o.onplaying = () => routeOut(); // (again) once it plays: some browsers apply it only then
    out = o;
    outOk = false;
    routeOut();
    void o.play().catch(() => {}); // held back until a tap: the element below keeps playing meanwhile
    source = ctx.createMediaStreamSource(stream);
    gain = ctx.createGain();
    panner = ctx.createStereoPanner();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser); // the level meter reads the radio's audio before our volume
    source.connect(gain).connect(panner).connect(dest);
    // The element keeps playing (Chrome only feeds a remote WebRTC stream to Web Audio while an
    // element plays it) but silent once our graph runs; then the graph is what the operator hears.
    ctx.onstatechange = follow;
    follow();
    if (ctx.state !== "running") void ctx.resume().catch(() => {});
  } catch (e) {
    fail(String((e as Error)?.message ?? e));
  }
}

function fail(why: string) {
  console.warn("[yc] mixer off:", why);
  failed = why;
  teardown();
  // Volume and mute still apply, on the element (a radio muted while the other transmits stays muted).
  if (element) {
    element.muted = want.mute;
    element.volume = Math.min(1, linear({ ...want, mute: false }));
  }
}

function apply() {
  if (!gain || !panner || !ctx) return;
  const t = ctx.currentTime;
  // 30 ms glides: no clicks when a radio is muted for TX or the ears are swapped.
  gain.gain.setTargetAtTime(linear(want), t, 0.03);
  panner.pan.setTargetAtTime(clamp(want.pan, -1, 1), t, 0.03);
  follow();
}

/** The receive stream and its element (audio.tsx); undefined when the stream goes. */
export function ycMixSetStream(el: HTMLAudioElement | undefined, s: MediaStream | undefined) {
  if (el === element && s === stream) return;
  teardown();
  element = el;
  stream = s;
  if (element && stream && (want.gainDb !== 0 || want.pan !== 0 || want.mute)) {
    build();
    apply();
  }
}

/** Follows SolidSDR's output device setting. */
export function ycMixSetSink(id: string) {
  if (id === sink) return;
  failed = ""; // another device: worth another try
  sink = id;
  outOk = false;
  triedGum = false;
  routeOut();
}

const chosen = () => !!sink && sink !== "default";

/**
 * Puts the mixer's output on the chosen device and confirms it. A browser that refuses (no tap
 * in this view yet, or the device not exposed to this frame) gets a silent microphone check once
 * (the operator gave that permission for transmit) and another try on every tap or key here.
 */
function routeOut() {
  const o = out;
  if (!o) return;
  if (!chosen()) {
    outOk = true;
    sinkErr = "";
    return follow();
  }
  if (!o.setSinkId) return fail("this browser cannot send the mixer to the chosen output device");
  if (FIREFOX) return fail(FIREFOX_WHY);
  const dev = sink;
  o.setSinkId(dev).then(
    () => {
      if (o !== out) return;
      const sinkId = (o as SinkElement & { sinkId?: string }).sinkId;
      outOk = sink === dev && (sinkId === undefined || sinkId === dev);
      sinkErr = outOk ? "" : "the browser did not move it to the chosen device";
      follow();
    },
    async (e: unknown) => {
      if (o !== out) return;
      outOk = false;
      sinkErr = String((e as Error)?.message ?? e);
      follow();
      if (triedGum || !navigator.mediaDevices?.getUserMedia) return;
      triedGum = true;
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const t of s.getTracks()) t.stop();
        routeOut();
      } catch {
        // no permission here: the next tap or key in this view tries again
      }
    },
  );
}

/** Sets volume, ear and mute; the first call that changes anything starts the mixer. */
export function ycMix(m: YcMix) {
  want = {
    gainDb: typeof m.gainDb === "number" && !Number.isNaN(m.gainDb) ? m.gainDb : want.gainDb,
    pan: typeof m.pan === "number" && Number.isFinite(m.pan) ? m.pan : want.pan,
    mute: typeof m.mute === "boolean" ? m.mute : want.mute,
  };
  // Back to plain (0 dB, both ears, not muted): no mixer at all, the element plays as before.
  if (want.gainDb === 0 && want.pan === 0 && !want.mute) {
    teardown();
    return;
  }
  // No mixer here (see failed): only mute and volume, on the element.
  if (failed) {
    if (element) {
      element.muted = want.mute;
      element.volume = Math.min(1, linear({ ...want, mute: false }));
    }
    return;
  }
  build();
  apply();
}

/** Starts the mixer's audio after a tap if the browser held it back. */
export function ycMixResume() {
  if (ctx && ctx.state !== "running") void ctx.resume().catch(() => {});
  if (out?.paused) void out.play().catch(() => {});
  if (out && !outOk) routeOut();
}
// Any tap or key inside this view lets a held-back mixer start (the first-play listeners in
// audio.tsx are gone by the time SO2R starts the mixer).
for (const ev of ["pointerdown", "keydown", "touchend"] as const) window.addEventListener(ev, ycMixResume, true);

/** The radio's receive level now in dBFS (RMS), or undefined without the mixer. */
export function ycMixLevel(): number | undefined {
  if (!analyser) return undefined;
  if (!samples || samples.length !== analyser.fftSize) samples = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const v of samples) sum += v * v;
  const rms = Math.sqrt(sum / samples.length);
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}

/** For the console's Mix dialog: what this view's audio is doing now. */
export const ycMixState = () => ({
  ...want,
  mixer: ctx ? (ctx.state === "running" && out?.paused ? "suspended" : ctx.state === "running" && !outOk ? "waiting-device" : ctx.state) : failed ? "off" : "plain",
  failed: failed || (ctx && !outOk ? sinkErr : ""),
  sink: sink || "default",
  playing: !!element && !element.paused,
  elementMuted: !!element?.muted,
  level: ycMixLevel(),
});
export type YcMixState = ReturnType<typeof ycMixState>;

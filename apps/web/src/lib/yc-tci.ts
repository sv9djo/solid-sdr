// Youth Console v8 (10-31): TCI audio through YC Link. The console page passes the radio's
// receive audio (as this view plays it) to YC Link on the operator's PC, and plays the audio a
// TCI program (WSJT-X, JTDX ...) sends into the remote audio TX stream instead of the microphone.
// Nothing here runs until the console asks for it.

// Two small AudioWorklet processors, loaded from a Blob: "yc-tap" hands out mono blocks of the
// receive audio, "yc-feed" plays queued mono samples (about 100 ms buffered before it starts,
// at most 1 s kept so the delay cannot grow).
const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs) {
    const i = inputs[0];
    if (i && i.length) {
      const a = i[0], b = i[1] || a;
      for (let k = 0; k < a.length; k++) {
        this.buf[this.n++] = (a[k] + b[k]) / 2;
        if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(1024); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("yc-tap", Tap);
class Feed extends AudioWorkletProcessor {
  constructor() {
    super(); this.q = []; this.off = 0; this.size = 0; this.run = false;
    this.port.onmessage = (e) => {
      if (e.data === "clear") { this.q = []; this.off = 0; this.size = 0; this.run = false; return; }
      this.q.push(e.data); this.size += e.data.length;
      while (this.size - this.off > sampleRate && this.q.length > 1) { this.size -= this.q[0].length; this.q.shift(); this.off = 0; }
    };
  }
  process(_, outputs) {
    const out = outputs[0], o = out[0];
    if (!o) return true;
    if (!this.run && this.size - this.off >= sampleRate / 10) this.run = true;
    for (let k = 0; k < o.length; k++) {
      const c = this.run ? this.q[0] : undefined;
      if (!c) { o[k] = 0; this.run = false; continue; }
      o[k] = c[this.off++];
      if (this.off >= c.length) { this.size -= c.length; this.q.shift(); this.off = 0; }
    }
    for (let ch = 1; ch < out.length; ch++) out[ch].set(o);
    return true;
  }
}
registerProcessor("yc-feed", Feed);
`;

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

/** Loads the processors into a context (once). */
export function ycWorklets(ctx: BaseAudioContext): Promise<void> {
  let p = loaded.get(ctx);
  if (!p) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    p = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    loaded.set(ctx, p);
  }
  return p;
}

let tap: { ctx: AudioContext; source: MediaStreamAudioSourceNode; node: AudioWorkletNode; sink: GainNode } | undefined;
let tapStream: MediaStream | undefined;
let tapCb: ((pcm: Float32Array, rate: number) => void) | undefined;

function tapStop() {
  if (!tap) return;
  tap.node.port.onmessage = null;
  tap.source.disconnect();
  tap.node.disconnect();
  tap.sink.disconnect();
  void tap.ctx.close().catch(() => {});
  tap = undefined;
}

async function tapStart() {
  tapStop();
  const stream = tapStream;
  const cb = tapCb;
  if (!stream || !cb) return;
  const ctx = new AudioContext({ latencyHint: "playback" });
  await ycWorklets(ctx);
  if (tapStream !== stream || tapCb !== cb) {
    void ctx.close();
    return;
  }
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "yc-tap", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  const sink = ctx.createGain();
  sink.gain.value = 0; // pulled by the graph, never heard (the view's own element plays the audio)
  source.connect(node);
  node.connect(sink);
  sink.connect(ctx.destination);
  node.port.onmessage = (e: MessageEvent<Float32Array>) => tapCb?.(e.data, ctx.sampleRate);
  tap = { ctx, source, node, sink };
  if (ctx.state !== "running") await ctx.resume().catch(() => {});
}

/** The view's receive stream (audio.tsx); a running tap follows it. */
export function ycTciSetStream(s: MediaStream | undefined) {
  if (s === tapStream) return;
  tapStream = s;
  if (tapCb) void tapStart().catch((e) => console.warn("[yc] tci tap", e));
  else tapStop();
}

/** The view's receive stream (v8 10-31: the console records QSOs from it). */
export function ycTciStream(): MediaStream | undefined {
  return tapStream;
}

/** Receive audio to cb (mono blocks, rate Hz) until called with undefined. */
export async function ycTciTap(cb: ((pcm: Float32Array, rate: number) => void) | undefined): Promise<void> {
  tapCb = cb;
  if (!cb) return tapStop();
  if (!tapStream) throw new Error("No receive audio yet");
  await tapStart();
}

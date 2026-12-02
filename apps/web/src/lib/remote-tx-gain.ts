import { ycWorklets } from "./yc-tci";

/**
 * Map radio mic level 0–100 to a linear amplitude.
 * 0 is mute, 50 is unity, and 100 is +20 dB (gain 10).
 * The lower half is linear so the control can reach silence.
 * The upper half is logarithmic, 0.4 dB per step.
 */
export function micLevelToGain(level: number): number {
  if (level <= 0) return 0;
  if (level >= 100) return 10;
  if (level <= 50) return level / 50;
  return 10 ** ((level - 50) / 50);
}

/**
 * One GainNode in front of a stable output stream.
 * Swap the microphone with `setInput`. Callers publish `stream` once.
 */
export class RemoteTxGain {
  private readonly context = new AudioContext();
  private readonly gain: GainNode;
  private source?: MediaStreamAudioSourceNode;
  private input?: MediaStream;
  private closed = false;
  // Youth Console voice message playing instead of the microphone, and how its promise ends.
  private clip?: { node: AudioBufferSourceNode; done: () => void };
  // Youth Console TCI audio (v8 10-31) playing instead of the microphone.
  private feed?: AudioWorkletNode;
  readonly stream: MediaStream;

  constructor(micLevel: number) {
    this.gain = this.context.createGain();
    this.gain.gain.value = micLevelToGain(micLevel);
    const destination = this.context.createMediaStreamDestination();
    this.gain.connect(destination);
    this.stream = destination.stream;
  }

  async setInput(input: MediaStream): Promise<void> {
    if (this.closed) {
      for (const track of input.getTracks()) track.stop();
      return;
    }
    this.source?.disconnect();
    for (const track of this.input?.getTracks() ?? []) track.stop();
    this.input = input;
    this.source = this.context.createMediaStreamSource(input);
    if (!this.clip && !this.feed) this.source.connect(this.gain);
    if (this.context.state !== "running") await this.context.resume();
  }

  /**
   * Plays an encoded clip (WAV, MP3, OGG) into the TX stream instead of the microphone.
   * Resolves when it has played to the end or was stopped; `cancelled` is asked again once the
   * clip is decoded, so a stop during decoding is not missed.
   */
  async playClip(data: ArrayBuffer, cancelled?: () => boolean): Promise<void> {
    if (this.closed) throw new Error("Remote audio is closed");
    this.stopClip();
    const buffer = await this.context.decodeAudioData(data.slice(0));
    if (this.closed || cancelled?.()) return;
    if (this.context.state !== "running") await this.context.resume();
    this.stopClip();
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.gain);
    this.source?.disconnect(); // the microphone is muted while the clip plays
    return new Promise<void>((resolve) => {
      const clip = {
        node,
        done: () => {
          if (this.clip !== clip) return;
          this.clip = undefined;
          node.onended = null;
          node.disconnect();
          if (!this.closed && !this.feed) this.source?.connect(this.gain);
          resolve();
        },
      };
      this.clip = clip;
      node.onended = clip.done;
      node.start();
    });
  }

  /** Stops a playing clip; the microphone is live again. */
  stopClip(): void {
    const clip = this.clip;
    if (!clip) return;
    try {
      clip.node.stop();
    } catch {}
    clip.done();
  }

  get playing(): boolean {
    return !!this.clip;
  }

  /** Sample rate of the TX graph (TCI audio is sent here at this rate). */
  get sampleRate(): number {
    return this.context.sampleRate;
  }

  /**
   * TCI audio (Youth Console v8): plays samples pushed with `pushFeed` instead of the microphone
   * until `stopFeed`. A voice message playing is stopped first.
   */
  async startFeed(): Promise<void> {
    if (this.closed) throw new Error("Remote audio is closed");
    if (this.feed) return;
    this.stopClip();
    await ycWorklets(this.context);
    if (this.closed || this.feed) return;
    const node = new AudioWorkletNode(this.context, "yc-feed", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    this.source?.disconnect(); // the microphone is muted while TCI audio plays
    node.connect(this.gain);
    this.feed = node;
    if (this.context.state !== "running") await this.context.resume();
  }

  /** Queues TCI audio (mono, at `sampleRate`). */
  pushFeed(pcm: Float32Array): void {
    this.feed?.port.postMessage(pcm, [pcm.buffer]);
  }

  /** Ends TCI audio; the microphone is live again. */
  stopFeed(): void {
    const node = this.feed;
    if (!node) return;
    this.feed = undefined;
    node.port.postMessage("clear");
    node.disconnect();
    if (!this.closed && !this.clip) this.source?.connect(this.gain);
  }

  get feeding(): boolean {
    return !!this.feed;
  }

  setMicLevel(level: number): void {
    if (this.closed) return;
    this.gain.gain.value = micLevelToGain(level);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopClip();
    this.stopFeed();
    this.source?.disconnect();
    this.gain.disconnect();
    for (const track of this.input?.getTracks() ?? []) track.stop();
    this.input = undefined;
    for (const track of this.stream.getTracks()) track.stop();
    if (this.context.state !== "closed") await this.context.close();
  }
}

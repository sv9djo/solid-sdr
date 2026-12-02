import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { type SliceSelector, useControls } from "~/context/controls";
import useFlexRadio from "~/context/flexradio";
import { usePreferences } from "~/context/preferences";
import { useRtc } from "~/context/rtc";
import { useRuntime } from "~/context/runtime";
import type { EqualizerBand } from "@repo/flexlib/flex/state/equalizer";
import type { SliceController } from "@repo/flexlib/flex/slice";
import { VOICE_MODES, ycTxGain } from "~/lib/yc-voice";
import { ycAudioBlocked } from "~/lib/yc-audio";
import { ycTciStream, ycTciTap } from "~/lib/yc-tci";
import { type YcMix, type YcMixState, ycMix, ycMixLevel, ycMixState } from "~/lib/yc-mix";
import { ycPanScale, ycSetPanScale } from "~/lib/yc-display";

const EQUALIZER_BANDS: EqualizerBand[] = ["32Hz", "63Hz", "125Hz", "250Hz", "500Hz", "1000Hz", "2000Hz", "4000Hz", "8000Hz"];

// Youth Console bridge. The console page embeds SolidSDR (same origin) and
// drives the operator's active slice through window.ycBridge: band and mode
// buttons, frequency/mode typed in the logger, and push-to-talk. PTT state
// lives here so a key released in either window, a lost focus or the TX
// time limit always ends transmission.

export interface YcBridgeConfig {
  /** KeyboardEvent.code that keys the transmitter while held. */
  pttCode?: string;
  /** Longest single transmission in seconds; 0 = no limit. */
  txLimitSec?: number;
  /** Gets every other key pressed inside SolidSDR (logger hotkeys); true = handled. */
  onKey?: (event: KeyboardEvent) => boolean | void;
  /** Called whenever push-to-talk keys or unkeys. */
  onPtt?: (on: boolean) => void;
  onTxLimit?: () => void;
  /** Bands this radio must not transmit on right now (e.g. the band RUN2 is on). */
  blockedBands?: string[];
  /** Called when transmit was refused because of blockedBands. */
  onBlocked?: (band: string) => void;
  /** Called when the operator clicks a spot on the panadapter (the radio tunes to it). */
  onSpot?: (callsign: string, freqMHz: number) => void;
  /** TX delay floor in ms, kept on the radio for the whole session (see sessionDefaults). */
  minTxDelayMs?: number;
  /** Small WebRTC jitter buffer for the receive audio (less delay, may crackle on a poor link). */
  lowLatencyAudio?: boolean;
  /**
   * SO2R with two radios: why this radio must not transmit now (the other radio is on the air),
   * or undefined. Asked before every PTT, CW and voice message; a transmission that starts anyway
   * (SolidSDR's MOX button) is stopped at once.
   */
  inhibitTx?: () => string | undefined;
  /** Called when transmit was refused or stopped because of inhibitTx. */
  onInhibit?: (reason: string) => void;
}

/** Display data the radio sends to this view (SO2R with two radios on a slow station upload). */
export interface YcDisplay {
  /** Panadapter frames per second (1..30). */
  fps?: number;
  /** Waterfall line speed 0..100 (0 = one line every 5 s, practically off). */
  lineSpeed?: number;
  /** Share of the panadapter's pixels sent as FFT bins (0.25..1). */
  panScale?: number;
}

/** What this view's WebRTC link carries, from the browser's statistics. */
export interface YcNetStats {
  /** Everything received (audio + panadapter + waterfall + meters), kbit/s since the last call. */
  rxKbps: number;
  /** Audio only, kbit/s. */
  audioKbps: number;
  /** Audio packets lost since the last call, %. */
  lossPct: number;
  jitterMs?: number;
  rttMs?: number;
  /** v8.1: the connection in use: each end's candidate type (host, srflx, prflx, relay), address and protocol. */
  path?: { local: YcCandidate; remote: YcCandidate };
}
export interface YcCandidate {
  type?: string;
  address?: string;
  port?: number;
  protocol?: string;
  /** For a relay: how this browser reaches the TURN server (udp, tcp, tls). */
  relayProtocol?: string;
}

/** Where the receive audio delay comes from, in ms (the radio's own DSP filter is not included). */
export interface YcAudioDelay {
  /** Jitter buffer, network (one way), output device and the sum. */
  jitterMs?: number;
  networkMs?: number;
  outputMs?: number;
  totalMs: number;
  /** The browser accepted the small jitter buffer target. */
  lowLatency: boolean;
  /** The audio goes through the TURN relay (UDP blocked on this network). */
  relay?: boolean;
}

/** A DX cluster spot for the panadapter. */
export interface YcSpot {
  callsign: string;
  freqMHz: number;
  /** CW, SSB or DIGI; sets the colour. */
  mode: string;
  comment?: string;
  spotter?: string;
  /** Spot time, ms since 1970. */
  at?: number;
  lifetimeSec: number; color?: string; // v8 (10-28): #AARRGGBB from the console (band map colours), else the mode colour
}

/** What the console sets when an operator takes the radio. */
export interface YcSessionDefaults {
  /** TX profile to load, if the radio has it. */
  txProfile?: string;
  /** Mic input, e.g. "PC" for remote audio. */
  micInput?: string;
  /** Raise the TX delay to at least this (amplifier and LAN keying lose the first CW element below it). */
  minTxDelayMs?: number;
}

/** Receive DSP the console keeps per operator and mode family (CW, SSB, DIGI). */
export interface YcDsp {
  nb?: boolean;
  nbLevel?: number;
  nr?: boolean;
  nrLevel?: number;
  anf?: boolean;
  anfLevel?: number;
  wnb?: boolean;
  wnbLevel?: number;
  apf?: boolean;
  apfLevel?: number;
  agcMode?: string;
  agcThreshold?: number;
}

/** The MIC settings the console keeps per operator (the rest stays as the session profile has it). */
export interface YcMicSettings {
  micSelection?: string;
  micLevel?: number;
  micBoost?: boolean;
  micBias?: boolean;
  companderEnabled?: boolean;
  companderLevel?: number;
  speechProcessorEnabled?: boolean;
  speechProcessorLevel?: number;
  txFilterLowHz?: number;
  txFilterHighHz?: number;
  eqEnabled?: boolean;
  eq?: Partial<Record<EqualizerBand, number>>;
}

export interface YcBridge {
  status(): {
    connected: boolean;
    freqMHz?: number;
    mode?: string;
    band?: string;
    mox: boolean;
    txAllowed: boolean;
    /** Frequency of this operator's transmit slice (differs from freqMHz in SPLIT). */
    txFreqMHz?: number;
    split: boolean;
    /** The radio's CW keyer speed. */
    wpm?: number;
    /** Panadapter of the operator's slice: width and centre. */
    panBwMHz?: number;
    panCenterMHz?: number;
    /** Band Zoom or Segment Zoom is on: the radio sets the width itself. */
    zoomLocked: boolean;
    /** The radio's RF power (percent of the radio's maximum, i.e. watts on a 100 W radio). */
    rfPower?: number;
    /** SPLIT offset (TX minus RX) in Hz while SPLIT is on. */
    splitHz?: number;
    /** The radio's TX delay in ms. */
    txDelayMs?: number;
    /** A voice message is playing. */
    voice: boolean;
    /** SO2R on this radio: two slices on two panadapters; undefined when off. */
    so2r?: YcSo2rStatus;
    /** RIT of the active slice (YC Link FlexControl knob). */
    rit?: { on: boolean; hz: number };
    /** The browser holds the receive audio back until a tap in SolidSDR (iPhone, iPad). */
    audioBlocked: boolean;
    /** On the air now: PTT, a voice message, MOX or CW break-in. */
    transmitting: boolean;
    /** The display data now asked for (see setDisplay), or undefined for the radio's own. */
    display?: YcDisplay;
    /** 11-09: receive volume (AF, 0..100) of the operator's slice: kept per band by the console. */
    volume?: number;
    /** 11-09: CW break-in (semi, with delay), its delay in ms and CWX full break-in (QSK). */
    cw?: { breakIn: boolean; delayMs?: number; qsk: boolean };
  };
  tune(freqMHz: number): Promise<void>;
  setMode(mode: string): Promise<void>;
  setBand(band: string): Promise<void>;
  ptt(on: boolean): Promise<void>;
  /**
   * CW through this SolidSDR session's CWX keyer (the server checks the operator's rights).
   * In SO2R it goes out on the focused slice, or on `slice` (Ctrl+F-keys: the other radio).
   */
  sendCw(text: string, slice?: 1 | 2): Promise<void>;
  eraseCw(count: number): Promise<void>;
  stopCw(): Promise<void>;
  setWpm(wpm: number): Promise<void>;
  /** Current MIC settings of the radio, or undefined before the radio reported them. */
  micSnapshot(): YcMicSettings | undefined;
  /** Sends MIC settings to the radio; returns the names of settings the radio refused. */
  applyMic(settings: YcMicSettings): Promise<string[]>;
  micProfiles(): { list: string[]; selected?: string; autoSave: boolean };
  /** Radio-wide profile auto-save on or off (admin sessions only; SolidSDR refuses it for operators). */
  setProfileAutoSave(on: boolean): Promise<void>;
  loadMicProfile(name: string): Promise<void>;
  /** Saves the radio's current MIC settings as a new MIC profile (admin sessions only). */
  createMicProfile(name: string): Promise<void>;
  /** SPLIT: transmit on a second slice offsetHz above the active one; null switches it off. */
  split(offsetHz: number | null): Promise<void>;
  /** TX profile, mic input and TX delay for a new session; returns what the radio refused. */
  sessionDefaults(d: YcSessionDefaults): Promise<string[]>;
  /** Sets the panadapter width (and centre, default: the operator's frequency). */
  setZoom(bwMHz: number, centerMHz?: number): Promise<void>;
  /** Receive DSP of the operator's slice, or undefined before the radio reported it. */
  dspSnapshot(): YcDsp | undefined;
  /** Sends receive DSP to the operator's slice; returns the names of settings the radio refused. */
  applyDsp(d: YcDsp): Promise<string[]>;
  /** Transmit monitor (hearing your own SSB through the radio) on or off. */
  setMonitor(on: boolean): Promise<void>;
  /** 11-09: receive volume (AF, 0..100) of the operator's slice (the console keeps it per band). */
  setVolume(level: number): Promise<void>;
  /**
   * 11-09: CW for a new session: no full break-in (CWX QSK off), break-in with this delay
   * (the radio raises it to one dit at slow speeds). Returns what the radio refused.
   */
  cwDefaults(d: { delayMs: number }): Promise<string[]>;
  /** RF power in percent (watts on a 100 W radio): drive for the amplifier. */
  /** Receive audio delay estimate from the WebRTC statistics, or undefined without audio. */
  audioDelay(): Promise<YcAudioDelay | undefined>;
  setPower(pct: number): Promise<void>;
  /** Station name SmartSDR and other clients show for this connection. */
  setStation(name: string): Promise<void>;
  /** Shows cluster spots on the panadapter (they expire by themselves on the radio). */
  addSpots(spots: YcSpot[]): Promise<void>;
  /** Removes the spots this console added. */
  clearSpots(): Promise<void>;
  /**
   * Voice message: keys the transmitter, plays the clip (WAV, MP3, OGG) into the remote audio
   * TX stream instead of the microphone and unkeys at the end. Only in SSB, AM and FM.
   * Push-to-talk pressed while it plays stops it and leaves the operator on the air.
   */
  playVoice(data: ArrayBuffer): Promise<void>;
  /** Stops a voice message (and unkeys if the message keyed the transmitter). */
  stopVoice(): void;
  /**
   * SO2R on one radio: a second slice on its own panadapter (on), or back to one slice (off).
   * antennas[0] is for the operator's slice, antennas[1] for the new one. Returns what the radio refused.
   */
  so2r(on: boolean, antennas?: YcSo2rAntennas[]): Promise<string[]>;
  /** Moves receive, keyboard and logger focus to slice 1 or 2; transmit follows once the radio is not transmitting. */
  so2rFocus(n: 1 | 2): Promise<void>;
  /** Headphones in SO2R: the focused slice only, both (slice 1 left, slice 2 right) or the other slice only. */
  so2rAudio(mode: YcAudioMode): Promise<void>;
  /** SO2R: tunes slice n without moving the focus (radio 2's CAT port in N1MM or DXLog). */
  so2rTune(n: 1 | 2, freqMHz: number): Promise<void>;
  /** SO2R: mode of slice n without moving the focus. */
  so2rMode(n: 1 | 2, mode: string): Promise<void>;
  /**
   * Paddle CW from YC Link: one key edge stamped with the keyer's own time in ms. The radio
   * rebuilds the element spacing from these times, so network jitter does not change the CW.
   * A key left down goes up by itself after 3 s.
   */
  cwKey(down: boolean, ms: number): Promise<void>;
  /** RIT of the active slice on or off, offset in Hz (kept within ±9990 Hz). */
  rit(on: boolean, hz: number): Promise<void>;
  /** Receive audio volume (dB), ear (pan) and mute for SO2R with two radios. */
  audioMix(m: YcMix): void;
  /** Receive level now in dBFS (RMS), once audioMix has started the mixer. */
  audioLevel(): number | undefined;
  /** What the receive audio is doing (mixer state, output device, element playing) for the Mix dialog. */
  audioState(): YcMixState;
  /** v8 (10-28): this view's audio devices (SolidSDR's audio settings), "default" = the PC's. */
  audioDevices(): { input: string; output: string };
  /** Sets them, as SolidSDR's audio settings do (the console's start-up audio chooser). */
  setAudioDevices(d: { input?: string; output?: string }): void;
  /**
   * Less display data from the radio (fps, waterfall speed, resolution) on this view's own
   * panadapters, kept on panadapters opened later; null puts back what they had. Returns what the radio refused.
   */
  setDisplay(d: YcDisplay | null): Promise<string[]>;
  /** Link use and quality from the WebRTC statistics, or undefined before the link is up. */
  netStats(): Promise<YcNetStats | undefined>;
  /**
   * v8 (10-31) TCI audio through YC Link: the receive audio as this view plays it, in mono
   * blocks, to cb (rate in Hz); undefined stops it.
   */
  tciTap(cb?: (pcm: Float32Array, rate: number) => void): Promise<void>;
  /**
   * TCI transmit audio in the remote audio TX stream instead of the microphone (on), or the
   * microphone again (off). Resolves to the TX sample rate; refused when remote audio TX is off.
   */
  tciTx(on: boolean): Promise<number>;
  /** Queues TCI transmit audio (mono, at the rate tciTx gave). */
  tciTxAudio(pcm: Float32Array): void;
  /** v8 (10-31) QSO recording: the receive audio stream this view plays (undefined before audio). */
  rxStream(): MediaStream | undefined;
  configure(config: YcBridgeConfig): void;
}

/** Flex antenna ports for one SO2R slice (empty = leave as it is). */
export interface YcSo2rAntennas {
  rx?: string;
  tx?: string;
}
export type YcAudioMode = "focus" | "stereo" | "other";
export interface YcSo2rStatus {
  focus: 1 | 2;
  /** Slice that transmits now (1 or 2). */
  tx: 1 | 2 | undefined;
  audio: YcAudioMode;
  slices: { freqMHz?: number; mode?: string; open: boolean }[];
}
const RX_PORTS = ["ANT1", "ANT2", "RX_A", "RX_B", "XVTR"];
const TX_PORTS = ["ANT1", "ANT2", "XVTR"];
const AUDIO_MODES: YcAudioMode[] = ["focus", "stereo", "other"];

declare global {
  interface Window {
    ycBridge?: YcBridge;
  }
}

const BAND_EDGES: Record<string, [number, number]> = {
  "160": [1.8, 2.0], "80": [3.5, 3.8], "60": [5.3, 5.45], "40": [7.0, 7.2], "30": [10.1, 10.15], "20": [14.0, 14.35],
  "17": [18.068, 18.168], "15": [21.0, 21.45], "12": [24.89, 24.99], "10": [28.0, 29.7], "6": [50.0, 52.0],
};

/** The blocked band a frequency falls in, or undefined. */
export function blockedBandAt(freqMHz: number | undefined, bands: string[] | undefined): string | undefined {
  if (!freqMHz || !bands?.length) return undefined;
  return bands.find((b) => {
    const e = BAND_EDGES[b];
    return !!e && freqMHz >= e[0] && freqMHz <= e[1];
  });
}

/** "SSB" picks the usual sideband: LSB below 10 MHz except 60 m, USB above. */
export function sidebandFor(mode: string, freqMHz: number): string {
  const m = mode.trim().toUpperCase();
  if (m !== "SSB") return m;
  const sixtyMetres = freqMHz >= 5.25 && freqMHz <= 5.45;
  return freqMHz < 10 && !sixtyMetres ? "LSB" : "USB";
}

const SPOT_SOURCE = "YC-Cluster";
const SPOT_COLORS: Record<string, string> = { CW: "#FFFFD54F", SSB: "#FF81C784", DIGI: "#FF4FC3F7" };
/** Flex spot text: no spaces (0x7f stands for one), no quotes or line breaks. */
const spotText = (s: string, max: number) =>
  s.replace(/[\x00-\x1f"\x7f]/g, "").trim().slice(0, max).replace(/ /g, "\x7f");

export function YcBridge() {
  const { state, radio } = useFlexRadio();
  const { preferences, setPreferences } = usePreferences();
  const { runtime, setRuntime } = useRuntime();
  const { dispatch } = useControls();
  const { peerConnection } = useRtc();
  let config: YcBridgeConfig = { pttCode: "ControlRight", txLimitSec: 180 };
  let keyed = false;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  // SPLIT is SolidSDR's own split (its SPLIT button on the slice does the same): a clone of the
  // receive slice, muted, that transmits. The pair lives in SolidSDR's runtime state, so a split
  // made with either button shows in the console and TX follows RX for both.
  const splitPair = createMemo(() => {
    const own = (id: string | null | undefined) => {
      const s = id != null ? state.status.slice[id] : undefined;
      return s && s.clientHandle === state.clientHandleInt ? s : undefined;
    };
    const pairs = Object.entries(runtime.split)
      .filter(([, v]) => v.parent == null && v.child != null)
      .map(([rx, v]) => ({ rx: own(rx), tx: own(v.child) }))
      .filter((p) => p.rx && p.tx) as { rx: NonNullable<ReturnType<typeof own>>; tx: NonNullable<ReturnType<typeof own>> }[];
    // The pair the operator works in: either half active, else the first one.
    const p = pairs.find((x) => x.rx.isActive || x.tx.isActive) ?? pairs[0];
    return p ? { rxId: p.rx.id, txId: p.tx.id } : undefined;
  });
  const splitOn = () => !!splitPair();
  // Panadapter width and centre before SPLIT zoomed in, restored when SPLIT goes off.
  let splitPrevZoom: { panId: string; bw: number } | undefined;
  // SO2R on one radio: slice ids, the second panadapter, headphones, and slice 1's antennas/pan to restore.
  let so2r:
    | { a: string; b: string; panB: string; audio: YcAudioMode; aAnt: YcSo2rAntennas; aPan?: number }
    | undefined;
  const [so2rOn, setSo2rOn] = createSignal(false);

  const activeSlice = () => {
    const r = radio();
    // In SPLIT the operator's slice is the receive slice, even if the TX slice is the active one.
    const pair = splitPair();
    const s =
      (pair && state.status.slice[pair.rxId]) ??
      Object.values(state.status.slice).find(
        (x) => x.isActive && x.clientHandle === state.clientHandleInt,
      );
    return r && s ? { state: s, ctrl: r.slice(s.id) } : undefined;
  };
  const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  const txSliceState = () =>
    Object.values(state.status.slice).find(
      (x) => x.isTransmitEnabled && x.clientHandle === state.clientHandleInt,
    );
  /** The guarded band the transmit slice is on, if any (the server refuses there too). */
  const blockedNow = () => blockedBandAt(txSliceState()?.frequencyMHz, config.blockedBands);

  // A voice message in progress; byPtt = it keyed the transmitter and unkeys at the end.
  let voice: { byPtt: boolean; stopped: boolean } | undefined;

  // SO2R: PTT still held after transmit moved to the focused slice.
  let pttWant = false;
  const ptt = async (on: boolean) => {
    if (!on) pttWant = false;
    if (voice) {
      // PTT pressed during a voice message: the operator takes over (stays keyed while held).
      if (on) voice.byPtt = false;
      voice.stopped = true;
      ycTxGain()?.stopClip();
    }
    if (on === keyed) return;
    const r = radio();
    if (on && (!r || !state.status.radio.txAllowed)) return;
    if (on && so2r) {
      pttWant = true;
      await txToFocus(true).catch((e) => console.warn("[yc] so2r tx", e));
      if (!pttWant) return; // released while transmit moved over
    }
    const blocked = on ? blockedNow() : undefined;
    if (blocked) {
      config.onBlocked?.(blocked);
      return;
    }
    const inhibit = on ? inhibitNow() : undefined;
    if (inhibit) {
      config.onInhibit?.(inhibit);
      return;
    }
    keyed = on;
    config.onPtt?.(on);
    clearTimeout(limitTimer);
    if (on && config.txLimitSec) {
      limitTimer = setTimeout(() => {
        void ptt(false);
        config.onTxLimit?.();
      }, config.txLimitSec * 1000);
    }
    try {
      await r?.setMox(on);
    } catch (e) {
      console.error("[yc] mox", e);
    }
  };

  /** SO2R with two radios: why this radio may not transmit now (asked of the console), if at all. */
  const inhibitNow = () => {
    try {
      return config.inhibitTx?.() || undefined;
    } catch {
      return undefined;
    }
  };
  // Display data asked for by the console, and what each of this view's panadapters had before.
  let display: YcDisplay | undefined;
  const displayOrig = new Map<string, { fps?: number; lineSpeed?: number }>();
  // v8 (10-28): the radio keeps panadapter fps and waterfall speed after this view is gone (SO2R
  // ended, page reloaded), so its own settings are also kept in this browser, per radio, until
  // they are put back; the next session on that radio restores them.
  type DisplayOwn = { fps?: number; lineSpeed?: number };
  const ownKey = () => `yc-display-own:${radio()?.serial ?? ""}`;
  const loadOwn = (): DisplayOwn | undefined => {
    try {
      const v = JSON.parse(localStorage.getItem(ownKey()) ?? "null");
      return v && typeof v === "object" ? { fps: Number(v.fps) || undefined, lineSpeed: Number.isFinite(v.lineSpeed) ? Number(v.lineSpeed) : undefined } : undefined;
    } catch {
      return undefined;
    }
  };
  const keepOwn = (o: DisplayOwn) => {
    try {
      if (!localStorage.getItem(ownKey())) localStorage.setItem(ownKey(), JSON.stringify(o));
    } catch {
      /* private window: this session only */
    }
  };
  const dropOwn = () => {
    try {
      localStorage.removeItem(ownKey());
    } catch {
      /* nothing kept */
    }
  };
  // Values only the console's display levels set (fps 12/6/5/3, waterfall 30 or still): a radio
  // left like that before its own settings were kept gets the usual ones back.
  const reducedFps = new Set([12, 6, 5, 3]);
  const reducedLine = new Set([30, 0]);
  let netLast: { at: number; bytes: number; audioBytes: number; lost: number; got: number } | undefined;
  /** Puts this view's panadapters back to the radio's own display settings. */
  async function restoreDisplay(r: NonNullable<ReturnType<typeof radio>>): Promise<string[]> {
    const failed: string[] = [];
    const kept = loadOwn();
    for (const pan of Object.values(state.status.panadapter)) {
      if (!pan || pan.clientHandle !== state.clientHandleInt) continue;
      const wf = pan.waterfallStreamId ? state.status.waterfall[pan.waterfallStreamId] : undefined;
      const o = displayOrig.get(pan.id) ??
        kept ?? { fps: reducedFps.has(pan.fps) ? 25 : undefined, lineSpeed: wf && reducedLine.has(wf.lineSpeed) ? 50 : undefined };
      if (o.fps !== undefined && pan.fps !== o.fps) await r.panadapter(pan.id)?.setFps(o.fps).catch(() => failed.push("panadapter fps"));
      if (wf && o.lineSpeed !== undefined && wf.lineSpeed !== o.lineSpeed) await r.waterfall(wf.id)?.setLineSpeed(o.lineSpeed).catch(() => failed.push("waterfall speed"));
    }
    displayOrig.clear();
    if (!failed.length) dropOwn();
    return failed;
  }
  // A radio left slow by an earlier session (its own settings kept above) gets them back as soon
  // as this view has its panadapter, unless the console asks for less (at most 3 tries).
  let restoreTries = 0;
  createEffect(() => {
    const pans = Object.values(state.status.panadapter).filter((p) => p && p.clientHandle === state.clientHandleInt);
    const r = radio();
    if (!r || !pans.length || display || restoreTries >= 3) return;
    untrack(() => {
      if (!loadOwn()) return;
      restoreTries++;
      void restoreDisplay(r).catch(() => {});
    });
  });
  async function applyDisplay(): Promise<string[]> {
    const r = radio();
    const d = display;
    const failed: string[] = [];
    if (!r || !d) return failed;
    for (const pan of Object.values(state.status.panadapter)) {
      if (!pan || pan.clientHandle !== state.clientHandleInt) continue;
      const wf = pan.waterfallStreamId ? state.status.waterfall[pan.waterfallStreamId] : undefined;
      if (!displayOrig.has(pan.id)) {
        const own = loadOwn() ?? { fps: pan.fps, lineSpeed: wf?.lineSpeed };
        displayOrig.set(pan.id, own);
        keepOwn(own);
      }
      if (d.fps !== undefined && pan.fps !== d.fps) await r.panadapter(pan.id)?.setFps(d.fps).catch(() => failed.push("panadapter fps"));
      if (wf && d.lineSpeed !== undefined && wf.lineSpeed !== d.lineSpeed) await r.waterfall(wf.id)?.setLineSpeed(d.lineSpeed).catch(() => failed.push("waterfall speed"));
    }
    return failed;
  }

  const bridge: YcBridge = {
    status() {
      const s = activeSlice()?.state;
      const pan = s?.panadapterStreamId
        ? state.status.panadapter[s.panadapterStreamId]
        : undefined;
      return {
        connected: !!radio() && state.clientHandle != null,
        freqMHz: s?.frequencyMHz,
        mode: s?.mode,
        band: pan?.band,
        mox: !!state.status.radio.mox,
        txAllowed: !!state.status.radio.txAllowed,
        txFreqMHz: txSliceState()?.frequencyMHz,
        split: splitOn(),
        splitHz: (() => {
          const p = splitPair();
          const rx = p && state.status.slice[p.rxId]?.frequencyMHz;
          const tx = p && state.status.slice[p.txId]?.frequencyMHz;
          return rx && tx ? Math.round((tx - rx) * 1e6) : undefined;
        })(),
        txDelayMs: state.status.radio.interlockTxDelayMs,
        wpm: state.status.cwx?.speed,
        panBwMHz: pan?.bandwidthMHz,
        panCenterMHz: pan?.centerFrequencyMHz,
        zoomLocked: !!pan && (!!pan.isBandZoomOn || !!pan.isSegmentZoomOn),
        rfPower: state.status.radio.rfPower,
        voice: !!voice,
        so2r: so2rStatus(),
        rit: s ? { on: !!s.ritEnabled, hz: s.ritOffsetHz ?? 0 } : undefined,
        audioBlocked: ycAudioBlocked(),
        transmitting: busyTx(),
        display: display ? { ...display } : undefined,
        volume: s?.audioGain,
        cw: state.status.radio.cwBreakIn === undefined ? undefined : {
          breakIn: !!state.status.radio.cwBreakIn,
          delayMs: state.status.radio.cwBreakInDelayMs,
          qsk: !!state.status.cwx?.qskEnabled,
        },
      };
    },
    async tune(freqMHz) {
      const s = activeSlice();
      if (!s?.ctrl) throw new Error("No active slice");
      const mode = s.state.mode;
      await s.ctrl.setFrequency(freqMHz);
      // Keep the usual sideband when SSB jumps to another band.
      if (mode === "USB" || mode === "LSB") {
        const side = sidebandFor("SSB", freqMHz);
        if (side !== mode) await s.ctrl.setMode(side);
      }
    },
    async setMode(mode) {
      const s = activeSlice();
      if (!s?.ctrl) throw new Error("No active slice");
      await s.ctrl.setMode(sidebandFor(mode, s.state.frequencyMHz));
    },
    async setBand(band) {
      const s = activeSlice();
      const pan = s?.state.panadapterStreamId
        ? radio()?.panadapter(s.state.panadapterStreamId)
        : undefined;
      if (!pan) throw new Error("No panadapter");
      await pan.setBand(band);
    },
    ptt,
    async sendCw(text, slice) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      if (so2r) await txToFocus(true, slice);
      const blocked = blockedNow();
      if (blocked) throw new Error(`Transmit blocked: ${blocked} m is guarded (RUN2 is there)`);
      const inhibit = inhibitNow();
      if (inhibit) throw new Error(inhibit);
      // Only characters the keyer knows; never quotes, pipes or line breaks.
      const clean = text.toUpperCase().replace(/[^A-Z0-9 /?.,=+\-]/g, "");
      if (clean) await r.cwx().send(clean);
    },
    async eraseCw(count) {
      await radio()?.cwx().erase(count);
    },
    async stopCw() {
      await radio()?.cwx().clearBuffer();
    },
    async setWpm(wpm) {
      await radio()?.cwx().setSpeed(wpm);
    },
    micSnapshot() {
      const r = state.status.radio;
      if (!radio() || !r || r.micSelection === undefined) return undefined;
      const tx = Object.values(state.status.equalizer ?? {}).find((e) => e?.id === "tx");
      const out: YcMicSettings = {
        micSelection: r.micSelection,
        micLevel: r.micLevel,
        micBoost: r.micBoost,
        micBias: r.micBias,
        companderEnabled: r.companderEnabled,
        companderLevel: r.companderLevel,
        speechProcessorEnabled: r.speechProcessorEnabled,
        speechProcessorLevel: r.speechProcessorLevel,
        txFilterLowHz: r.txFilterLowHz,
        txFilterHighHz: r.txFilterHighHz,
      };
      if (tx) {
        out.eqEnabled = tx.enabled;
        out.eq = Object.fromEntries(EQUALIZER_BANDS.map((b) => [b, tx.bands[b]]));
      }
      return out;
    },
    async applyMic(m) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      const failed: string[] = [];
      const step = async (name: string, fn: () => Promise<void>) => {
        try {
          await fn();
        } catch {
          failed.push(name);
        }
      };
      const cur = state.status.radio;
      // Only what differs, so a reconnect does not resend everything.
      if (m.micSelection !== undefined && m.micSelection !== cur.micSelection) await step("mic input", () => r.setMicSelection(m.micSelection!));
      if (m.micLevel !== undefined && m.micLevel !== cur.micLevel) await step("mic level", () => r.setMicLevel(m.micLevel!));
      if (m.micBoost !== undefined && m.micBoost !== cur.micBoost) await step("mic boost", () => r.setMicBoost(m.micBoost!));
      if (m.micBias !== undefined && m.micBias !== cur.micBias) await step("mic bias", () => r.setMicBias(m.micBias!));
      if (m.companderEnabled !== undefined && m.companderEnabled !== cur.companderEnabled) await step("compander", () => r.setCompanderEnabled(m.companderEnabled!));
      if (m.companderLevel !== undefined && m.companderLevel !== cur.companderLevel) await step("compander level", () => r.setCompanderLevel(m.companderLevel!));
      if (m.speechProcessorEnabled !== undefined && m.speechProcessorEnabled !== cur.speechProcessorEnabled) await step("processor", () => r.setSpeechProcessorEnabled(m.speechProcessorEnabled!));
      if (m.speechProcessorLevel !== undefined && m.speechProcessorLevel !== cur.speechProcessorLevel) await step("processor level", () => r.setSpeechProcessorLevel(m.speechProcessorLevel!));
      if (m.txFilterLowHz !== undefined && m.txFilterHighHz !== undefined && (m.txFilterLowHz !== cur.txFilterLowHz || m.txFilterHighHz !== cur.txFilterHighHz)) {
        await step("TX filter", () => r.setTxFilter(m.txFilterLowHz!, m.txFilterHighHz!));
      }
      const eq = r.equalizer("tx");
      if (m.eqEnabled !== undefined) await step("TX EQ", () => eq.setEnabled(m.eqEnabled!));
      if (m.eq && Object.keys(m.eq).length) await step("TX EQ levels", () => eq.setBands(m.eq!));
      return failed;
    },
    micProfiles() {
      const r = state.status.radio;
      return { list: [...(r?.profileMicList ?? [])], selected: r?.profileMicSelection, autoSave: !!r?.profileAutoSave };
    },
    async setProfileAutoSave(on) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      if (!!state.status.radio.profileAutoSave !== on) await r.setProfileAutoSave(on);
    },
    async loadMicProfile(name) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      await r.loadMicProfile(name);
    },
    async createMicProfile(name) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      await r.createMicProfile(name);
    },
    async split(offsetHz) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      if (so2r && offsetHz !== null) throw new Error("SPLIT is not available in SO2R");
      const pair = splitPair();
      const rx = activeSlice();
      if (!rx?.ctrl) throw new Error("No active slice");
      if (offsetHz === null) {
        splitOffAsked = Date.now();
        if (!pair) return;
        // SolidSDR's own SPLIT off: TX goes back to the receive slice and the clone is closed.
        dispatch({ target: "slice.split.enabled", slice: rx.state.indexLetter as SliceSelector, op: "set", value: false });
        for (let i = 0; i < 30 && splitPair(); i++) await wait(100);
        if (!state.status.slice[rx.state.id]?.isTransmitEnabled) await rx.ctrl.enableTransmit(true).catch(() => {});
        if (!rx.state.isActive) await rx.ctrl.setActive(true).catch(() => {});
        // Back to the width from before SPLIT, centred on the receive frequency.
        const prev = splitPrevZoom;
        splitPrevZoom = undefined;
        const pan = prev && prev.panId === rx.state.panadapterStreamId ? radio()?.panadapter(prev.panId) : undefined;
        if (pan) {
          await pan.setBandwidth(prev!.bw).catch(() => {});
          await pan.setCenterFrequency(rx.state.frequencyMHz).catch(() => {});
        }
        return;
      }
      const target = rx.state.frequencyMHz + offsetHz / 1e6;
      if (pair) {
        await r.slice(pair.txId)?.setFrequency(target, false);
        if (!rx.state.isActive) await rx.ctrl.setActive(true);
        return;
      }
      const panId = rx.state.panadapterStreamId;
      const before = panId ? state.status.panadapter[panId]?.bandwidthMHz : undefined;
      // SolidSDR's own SPLIT: it clones the slice, mutes the clone and gives it TX.
      dispatch({ target: "slice.split.enabled", slice: rx.state.indexLetter as SliceSelector, op: "set", value: true });
      for (let i = 0; i < 50 && !splitPair(); i++) await wait(100);
      const made = splitPair();
      if (!made) throw new Error("the radio did not open the TX slice (no free slice?)");
      const tx = r.slice(made.txId);
      try {
        if (!state.status.slice[made.txId]?.isTransmitEnabled) await tx?.enableTransmit(true);
        if (!state.status.slice[made.txId]?.isMuted) await tx?.setMute(true);
        await tx?.setFrequency(target, false);
        await rx.ctrl.setActive(true);
        if (panId && before) splitPrevZoom = { panId, bw: before };
        await zoomForSplit(panId, rx.state.frequencyMHz, target, rx.state.mode);
      } catch (e) {
        splitPrevZoom = undefined;
        dispatch({ target: "slice.split.enabled", slice: rx.state.indexLetter as SliceSelector, op: "set", value: false });
        throw e;
      }
    },
    async sessionDefaults(d) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      const failed: string[] = [];
      const cur = state.status.radio;
      if (d.txProfile && cur.profileTxSelection !== d.txProfile) {
        if (!cur.profileTxList?.includes(d.txProfile)) failed.push(`TX profile "${d.txProfile}" (the radio has none)`);
        else {
          await r.loadTxProfile(d.txProfile).catch(() => failed.push(`TX profile "${d.txProfile}"`));
          // The profile brings its own TX delay: wait until the radio reports it loaded.
          for (let i = 0; i < 20 && state.status.radio.profileTxSelection !== d.txProfile; i++) {
            await new Promise((ok) => setTimeout(ok, 100));
          }
        }
      }
      if (d.micInput && cur.micSelection?.toUpperCase() !== d.micInput.toUpperCase()) {
        await r.setMicSelection(d.micInput).catch(() => failed.push(`mic input ${d.micInput}`));
      }
      // After the TX profile, which carries its own TX delay. From here on the watcher below keeps
      // the floor (a TX profile, band change or reconnect can bring a lower delay back).
      if (d.minTxDelayMs) {
        await wait(200);
        setTxFloor(d.minTxDelayMs);
        const want = txDelayWanted();
        const now = state.status.radio.interlockTxDelayMs;
        if (want && !(now >= want)) await r.setTxDelayMs(want).catch(() => failed.push(`TX delay ${want} ms`));
      }
      return failed;
    },
    async setZoom(bwMHz, centerMHz) {
      const s = activeSlice();
      const pan = s?.state.panadapterStreamId ? radio()?.panadapter(s.state.panadapterStreamId) : undefined;
      if (!pan || !(bwMHz > 0)) return;
      await pan.setBandwidth(bwMHz);
      await pan.setCenterFrequency(centerMHz ?? s!.state.frequencyMHz);
    },
    dspSnapshot() {
      const s = activeSlice()?.state;
      if (!s || s.nbEnabled === undefined) return undefined;
      return {
        nb: s.nbEnabled, nbLevel: s.nbLevel, nr: s.nrEnabled, nrLevel: s.nrLevel,
        anf: s.anfEnabled, anfLevel: s.anfLevel, wnb: s.wnbEnabled, wnbLevel: s.wnbLevel,
        apf: s.apfEnabled, apfLevel: s.apfLevel, agcMode: s.agcMode, agcThreshold: s.agcThreshold,
      };
    },
    async applyDsp(d) {
      const s = activeSlice();
      if (!s?.ctrl) throw new Error("No active slice");
      const cur = s.state;
      const c = s.ctrl;
      const failed: string[] = [];
      const step = async (name: string, differs: boolean, fn: () => Promise<void>) => {
        if (!differs) return;
        await fn().catch(() => failed.push(name));
      };
      const lvl = (v: number | undefined) => v !== undefined && Number.isFinite(v) && v >= 0 && v <= 100;
      await step("NB", d.nb !== undefined && d.nb !== cur.nbEnabled, () => c.setNbEnabled(!!d.nb));
      await step("NB level", lvl(d.nbLevel) && d.nbLevel !== cur.nbLevel, () => c.setNbLevel(d.nbLevel!));
      await step("NR", d.nr !== undefined && d.nr !== cur.nrEnabled, () => c.setNrEnabled(!!d.nr));
      await step("NR level", lvl(d.nrLevel) && d.nrLevel !== cur.nrLevel, () => c.setNrLevel(d.nrLevel!));
      await step("ANF", d.anf !== undefined && d.anf !== cur.anfEnabled, () => c.setAnfEnabled(!!d.anf));
      await step("ANF level", lvl(d.anfLevel) && d.anfLevel !== cur.anfLevel, () => c.setAnfLevel(d.anfLevel!));
      await step("WNB", d.wnb !== undefined && d.wnb !== cur.wnbEnabled, () => c.setWnbEnabled(!!d.wnb));
      await step("WNB level", lvl(d.wnbLevel) && d.wnbLevel !== cur.wnbLevel, () => c.setWnbLevel(d.wnbLevel!));
      // APF only exists in CW: the radio refuses it in other modes.
      if (/^CW/i.test(cur.mode)) {
        await step("APF", d.apf !== undefined && d.apf !== cur.apfEnabled, () => c.setApfEnabled(!!d.apf));
        await step("APF level", lvl(d.apfLevel) && d.apfLevel !== cur.apfLevel, () => c.setApfLevel(d.apfLevel!));
      }
      const agc = d.agcMode && /^(off|slow|med|fast)$/.test(d.agcMode) ? d.agcMode : undefined;
      await step("AGC", !!agc && agc !== cur.agcMode, () => c.setAgcMode(agc!));
      await step("AGC threshold", lvl(d.agcThreshold) && d.agcThreshold !== cur.agcThreshold, () => c.setAgcSettings({ threshold: d.agcThreshold }));
      return failed;
    },
    async setMonitor(on) {
      const r = radio();
      if (!r || !state.status.radio.txMonitorAvailable) return;
      if (!!state.status.radio.txMonitorEnabled !== on) await r.setTxMonitorEnabled(on);
    },
    async setVolume(level) {
      const s = activeSlice();
      if (!s?.ctrl || !Number.isFinite(level)) return;
      const v = Math.max(0, Math.min(100, Math.round(level)));
      if (s.state.audioGain !== v) await s.ctrl.setAudioGain(v);
    },
    async cwDefaults(d) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      const failed: string[] = [];
      const cur = state.status.radio;
      if (state.status.cwx?.qskEnabled) await r.cwx().setQskEnabled(false).catch(() => failed.push("QSK off"));
      if (!cur.cwBreakIn) await r.setCwBreakIn(true).catch(() => failed.push("break-in"));
      const ms = Math.round(d.delayMs);
      if (!Number.isFinite(ms) || ms <= 0) return failed;
      // The CW messages go through CWX, which has a delay of its own (0 = full break-in): the same
      // delay. With "sync CWX" on the radio copies it to the CW delay and may answer with that
      // copy's range error at slow speeds while keeping the CWX value, so no error is shown for it.
      if (state.status.cwx?.delay !== ms) await r.cwx().setDelay(ms).catch(() => {});
      if (cur.cwBreakInDelayMs !== ms) await r.setCwBreakInDelayMs(ms).catch(() => failed.push(`break-in delay ${ms} ms`));
      return failed;
    },
    async setPower(pct) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      const p = Math.max(0, Math.min(100, Math.round(pct)));
      if (state.status.radio.rfPower !== p) await r.setRfPower(p);
    },
    async setStation(name) {
      await radio()?.setClientStationName(name);
    },
    async addSpots(list) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      // Spots this console added before, by callsign: one spot per callsign.
      const ours = new Map<string, string[]>();
      for (const old of Object.values(state.status.spot)) {
        if (old?.source !== SPOT_SOURCE) continue;
        ours.set(old.callsign, [...(ours.get(old.callsign) ?? []), old.id]);
      }
      const jobs: Promise<unknown>[] = [];
      for (const sp of list) {
        const call = sp.callsign.toUpperCase().replace(/[^A-Z0-9/]/g, "").slice(0, 20);
        if (!call || !(sp.freqMHz > 0)) continue;
        for (const id of ours.get(call) ?? []) jobs.push(r.spot(id)?.remove().catch(() => {}) ?? Promise.resolve());
        ours.delete(call);
        const life = Number.isFinite(sp.lifetimeSec) ? Math.max(60, Math.round(sp.lifetimeSec)) : 1200;
        const parts = [
          `rx_freq=${sp.freqMHz.toFixed(6)}`,
          `callsign=${call}`,
          `mode=${spotText(sp.mode, 8) || "CW"}`,
          `color=${sp.color && /^#[0-9A-F]{8}$/i.test(sp.color) ? sp.color : SPOT_COLORS[sp.mode] ?? SPOT_COLORS.CW}`,
          `source=${SPOT_SOURCE}`,
          `lifetime_seconds=${life}`,
          "trigger_action=tune",
        ];
        const spotter = sp.spotter ? spotText(sp.spotter.toUpperCase(), 20) : "";
        if (spotter) parts.push(`spotter_callsign=${spotter}`);
        if (sp.at && Number.isFinite(sp.at)) parts.push(`timestamp=${Math.round(sp.at / 1000)}`);
        const comment = sp.comment ? spotText(sp.comment, 60) : "";
        if (comment) parts.push(`comment=${comment}`);
        jobs.push(r.command(`spot add ${parts.join(" ")}`).catch((e) => console.warn("[yc] spot", e)));
      }
      await Promise.all(jobs);
    },
    async clearSpots() {
      const r = radio();
      if (!r) return;
      for (const sp of Object.values(state.status.spot)) {
        if (sp?.source === SPOT_SOURCE) await r.spot(sp.id)?.remove().catch(() => {});
      }
    },
    async playVoice(data) {
      const g = ycTxGain();
      if (!g) throw new Error("Remote audio TX is off in SolidSDR (Settings → Audio), so a voice message cannot be sent.");
      if (g.feeding) throw new Error("A TCI program (YC Link) is sending its audio now.");
      const mode = activeSlice()?.state.mode ?? "";
      if (!VOICE_MODES.includes(mode)) throw new Error("Voice messages are sent only in SSB, AM and FM.");
      if (!state.status.radio.txAllowed) throw new Error("This radio may not transmit now.");
      // Another message was playing: this one replaces it (and unkeys at the end if that one would have).
      const mine = { byPtt: !keyed || !!voice?.byPtt, stopped: false };
      if (voice) voice.stopped = true;
      g.stopClip();
      if (!keyed) {
        await ptt(true);
        if (!keyed) throw new Error("Transmit was refused.");
      }
      voice = mine;
      try {
        // Give the radio a moment to switch to transmit so the first word is not lost.
        if (mine.byPtt) await new Promise((r) => setTimeout(r, 150));
        if (keyed && !mine.stopped && voice === mine) await g.playClip(data, () => mine.stopped || !keyed);
      } finally {
        if (voice === mine) {
          voice = undefined;
          if (mine.byPtt && keyed) await ptt(false);
        }
      }
    },
    stopVoice() {
      if (voice) voice.stopped = true;
      ycTxGain()?.stopClip();
    },
    async so2r(on, antennas) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      if (!on) return so2rOff();
      if (so2r) return [];
      if (splitPair()) throw new Error("Switch SPLIT off first");
      const a = activeSlice();
      if (!a?.ctrl) throw new Error("No active slice");
      const pan = await r.createPanadapter({ x: 200 });
      const mine = () =>
        Object.values(state.status.slice).find(
          (x) => x.panadapterStreamId === pan.id && x.clientHandle === state.clientHandleInt,
        )?.id;
      // The radio normally puts a slice on a new panadapter by itself; if not, ask for one.
      for (let i = 0; i < 20 && !mine(); i++) await new Promise((ok) => setTimeout(ok, 100));
      let bId = mine();
      try {
        if (!bId) {
          const res = await r.command(`slice create pan=${pan.id} freq=${a.state.frequencyMHz.toFixed(6)} mode=${a.state.mode}`);
          bId = res.message?.trim();
          for (let i = 0; i < 20 && bId && !state.status.slice[bId]; i++) await new Promise((ok) => setTimeout(ok, 100));
        }
        const b = bId ? r.slice(bId) : undefined;
        if (!b || !bId) throw new Error("The radio has no free slice for SO2R");
        so2r = {
          a: a.state.id,
          b: bId,
          panB: pan.id,
          audio: "stereo",
          aAnt: { rx: a.state.rxAntenna, tx: a.state.txAntenna },
          aPan: a.state.audioPan,
        };
        setSo2rOn(true);
        const failed = [...(await setAntennas(a.ctrl, antennas?.[0], "slice 1")), ...(await setAntennas(b, antennas?.[1], "slice 2"))];
        await a.ctrl.setActive(true);
        await a.ctrl.enableTransmit(true).catch(() => failed.push("transmit on slice 1"));
        await applyAudio();
        return failed;
      } catch (e) {
        so2r = undefined;
        setSo2rOn(false);
        await pan.close().catch(() => {});
        throw e;
      }
    },
    async so2rFocus(n) {
      const s = so2r;
      const c = s ? radio()?.slice(n === 2 ? s.b : s.a) : undefined;
      if (!c) return;
      await c.setActive(true);
      // While transmitting the other slice keeps TX; it moves when the radio is quiet or the operator sends from here.
      if (!busyTx() && !keyed && !voice) await c.enableTransmit(true).catch((e) => console.warn("[yc] so2r tx", e));
    },
    async so2rAudio(mode) {
      if (!so2r || !AUDIO_MODES.includes(mode)) return;
      so2r.audio = mode;
      await applyAudio();
    },
    async so2rTune(n, freqMHz) {
      const { st, c } = so2rSlice(n);
      await c.setFrequency(freqMHz);
      if (st.mode === "USB" || st.mode === "LSB") {
        const side = sidebandFor("SSB", freqMHz);
        if (side !== st.mode) await c.setMode(side);
      }
    },
    async so2rMode(n, mode) {
      const { st, c } = so2rSlice(n);
      await c.setMode(sidebandFor(mode, st.frequencyMHz));
    },
    async rit(on, hz) {
      const s = activeSlice();
      if (!s?.ctrl) throw new Error("No active slice");
      const offset = Math.max(-9990, Math.min(9990, Math.round(hz) || 0));
      if (s.state.ritOffsetHz !== offset) await s.ctrl.setRitOffset(offset);
      if (!!s.state.ritEnabled !== on) await s.ctrl.setRitEnabled(on);
    },
    async cwKey(down, ms) {
      const r = radio();
      const handle = state.clientHandleInt;
      if (!r || handle == null) throw new Error("Not connected");
      clearTimeout(cwKeyTimer);
      if (down) {
        if (!state.status.radio.txAllowed) throw new Error("This radio may not transmit now.");
        const st = so2rStatus();
        if (st && st.tx !== st.focus) await txToFocus(true);
        const blocked = blockedNow();
        if (blocked) throw new Error(`Transmit blocked: ${blocked} m is guarded (RUN2 is there)`);
        const inhibit = inhibitNow();
        if (inhibit) throw new Error(inhibit);
        cwKeyTimer = setTimeout(() => void bridge.cwKey(false, ms + 3000).catch(() => {}), 3000);
      }
      const t = (Math.max(0, Math.floor(ms)) >>> 0).toString(16).toUpperCase();
      await r.command(`cw key ${down ? 1 : 0} time=0x${t} index=${cwKeyIndex++} client_handle=0x${handle.toString(16).toUpperCase()}`);
    },
    async audioDelay() {
      const pc = peerConnection();
      if (!pc) return undefined;
      const report = await pc.getStats();
      let inbound: (RTCInboundRtpStreamStats & { jitterBufferDelay?: number; jitterBufferEmittedCount?: number }) | undefined;
      let rtt: number | undefined;
      let localId: string | undefined;
      report.forEach((s) => {
        if (s.type === "inbound-rtp" && (s as RTCInboundRtpStreamStats).kind === "audio") inbound = s as typeof inbound;
        if (s.type === "candidate-pair" && (s as RTCIceCandidatePairStats).nominated && (s as RTCIceCandidatePairStats).currentRoundTripTime !== undefined) {
          rtt = (s as RTCIceCandidatePairStats).currentRoundTripTime;
          localId = (s as RTCIceCandidatePairStats).localCandidateId;
        }
      });
      // Youth Console: "-T" on the readout when this browser's side of the pair is a TURN relay.
      const relay = localId ? (report.get(localId) as { candidateType?: string } | undefined)?.candidateType === "relay" : false;
      if (!inbound?.jitterBufferEmittedCount) return undefined;
      // The jitter buffer now: change since the last reading (the totals average the whole call).
      const delay = inbound.jitterBufferDelay ?? 0;
      const count = inbound.jitterBufferEmittedCount;
      const prev = jbLast;
      jbLast = { delay, count };
      const jitterMs = prev && count > prev.count
        ? ((delay - prev.delay) / (count - prev.count)) * 1000
        : (delay / count) * 1000;
      const networkMs = rtt !== undefined ? (rtt * 1000) / 2 : undefined;
      const outputMs = outputLatencyMs();
      const totalMs = Math.round(jitterMs + (networkMs ?? 0) + (outputMs ?? 0) + OPUS_FRAME_MS);
      return {
        jitterMs: Math.round(jitterMs),
        networkMs: networkMs !== undefined ? Math.round(networkMs) : undefined,
        outputMs: outputMs !== undefined ? Math.round(outputMs) : undefined,
        totalMs,
        lowLatency: lowLatencyApplied,
        relay,
      };
    },
    audioMix(m) {
      ycMix(m);
    },
    audioLevel() {
      return ycMixLevel();
    },
    audioState() {
      return ycMixState();
    },
    audioDevices() {
      return { input: preferences.remoteAudio.tx.inputDeviceId || "default", output: preferences.remoteAudio.rx.outputDeviceId || "default" };
    },
    setAudioDevices(d) {
      const ok = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
      if (ok(d?.output) && d.output !== preferences.remoteAudio.rx.outputDeviceId) setPreferences("remoteAudio", "rx", "outputDeviceId", d.output);
      if (ok(d?.input) && d.input !== preferences.remoteAudio.tx.inputDeviceId) setPreferences("remoteAudio", "tx", "inputDeviceId", d.input);
    },
    async setDisplay(d) {
      const r = radio();
      if (!r) throw new Error("Not connected");
      if (!d) {
        display = undefined;
        ycSetPanScale(1);
        return restoreDisplay(r);
      }
      const clean: YcDisplay = {};
      if (Number.isFinite(d.fps)) clean.fps = Math.round(Math.min(30, Math.max(1, d.fps!)));
      if (Number.isFinite(d.lineSpeed)) clean.lineSpeed = Math.round(Math.min(100, Math.max(0, d.lineSpeed!)));
      if (Number.isFinite(d.panScale)) clean.panScale = Math.min(1, Math.max(0.25, d.panScale!));
      display = clean;
      if (ycPanScale() !== (clean.panScale ?? 1)) ycSetPanScale(clean.panScale ?? 1);
      return applyDisplay();
    },
    async tciTap(cb) {
      await ycTciTap(cb);
    },
    async tciTx(on) {
      const g = ycTxGain();
      if (!on) {
        g?.stopFeed();
        return g?.sampleRate ?? 0;
      }
      if (!g) throw new Error("Remote audio TX is off in SolidSDR (Settings → Audio), so TCI audio cannot be sent.");
      if (voice) voice.stopped = true;
      await g.startFeed();
      return g.sampleRate;
    },
    rxStream() {
      return ycTciStream();
    },
    tciTxAudio(pcm) {
      // A copy made here: the samples come from the console page (another window).
      ycTxGain()?.pushFeed(new Float32Array(pcm));
    },
    async netStats() {
      const pc = peerConnection();
      if (!pc) return undefined;
      const report = await pc.getStats();
      let bytes = 0;
      let audioBytes = 0;
      let lost = 0;
      let got = 0;
      let jitter: number | undefined;
      let rtt: number | undefined;
      let pairIds: [string, string] | undefined;
      report.forEach((s) => {
        if (s.type === "transport") bytes += (s as RTCTransportStats).bytesReceived ?? 0;
        if (s.type === "inbound-rtp" && (s as RTCInboundRtpStreamStats).kind === "audio") {
          const a = s as RTCInboundRtpStreamStats;
          audioBytes += a.bytesReceived ?? 0;
          lost += a.packetsLost ?? 0;
          got += a.packetsReceived ?? 0;
          jitter = a.jitter !== undefined ? a.jitter * 1000 : jitter;
        }
        if (s.type === "candidate-pair" && (s as RTCIceCandidatePairStats).nominated && (s as RTCIceCandidatePairStats).currentRoundTripTime !== undefined) {
          rtt = (s as RTCIceCandidatePairStats).currentRoundTripTime! * 1000;
          pairIds = [(s as RTCIceCandidatePairStats).localCandidateId, (s as RTCIceCandidatePairStats).remoteCandidateId];
        }
      });
      // Youth Console: which way the audio goes (direct or through the TURN relay), for the Data window.
      const cand = (id: string | undefined): YcCandidate => {
        const c = (id ? report.get(id) : undefined) as { candidateType?: string; address?: string; ip?: string; port?: number; protocol?: string; relayProtocol?: string } | undefined;
        return { type: c?.candidateType, address: c?.address ?? c?.ip, port: c?.port, protocol: c?.protocol, relayProtocol: c?.relayProtocol };
      };
      const path = pairIds ? { local: cand(pairIds[0]), remote: cand(pairIds[1]) } : undefined;
      const now = performance.now();
      const prev = netLast;
      netLast = { at: now, bytes, audioBytes, lost, got };
      if (!prev || now - prev.at < 200 || bytes < prev.bytes) return undefined;
      const sec = (now - prev.at) / 1000;
      const dLost = Math.max(0, lost - prev.lost);
      const dGot = Math.max(0, got - prev.got);
      return {
        rxKbps: Math.round(((bytes - prev.bytes) * 8) / 1000 / sec),
        audioKbps: Math.round((Math.max(0, audioBytes - prev.audioBytes) * 8) / 1000 / sec),
        lossPct: dLost + dGot ? Math.round((dLost / (dLost + dGot)) * 1000) / 10 : 0,
        jitterMs: jitter !== undefined ? Math.round(jitter) : undefined,
        rttMs: rtt !== undefined ? Math.round(rtt) : undefined,
        path,
      };
    },
    configure(next) {
      config = { ...config, ...next };
      if (next.minTxDelayMs !== undefined) setTxFloor(next.minTxDelayMs || 0);
      if (next.lowLatencyAudio !== undefined) setLowLatency(!!next.lowLatencyAudio);
    },
  };

  // ---- SO2R with two radios: a transmission the console did not allow stops at once ----
  // (SolidSDR's own MOX button, a stuck key, or both radios keyed in the same instant: the radio
  // that is told to stop first stays quiet, so two transmitters are never on the air together).
  createEffect(() => {
    if (!busyTx() || !radio()) return;
    untrack(() => {
      const why = inhibitNow();
      if (!why) return;
      keyed = false;
      clearTimeout(limitTimer);
      void radio()?.cwx().clearBuffer().catch(() => {});
      void radio()?.setMox(false).catch(() => {});
      if (voice) {
        voice.stopped = true;
        ycTxGain()?.stopClip();
      }
      config.onPtt?.(false);
      config.onInhibit?.(why);
    });
  });

  // ---- 8.2.2: the ATU and its memories stay off on the station radios ----
  // The switches are gone from SolidSDR and the gateway refuses "atu start"; this also turns off an
  // ATU or ATU memory found on (left on from SmartSDR or the front panel) whenever a view is open.
  createEffect(() => {
    const r = radio();
    const s = state.status.radio;
    if (!r || state.clientHandle == null || !s.atuPresent) return;
    const st = s.atuTuneStatus;
    const engaged = !st.startsWith("TGXL") && (st.endsWith("_OK") || st.endsWith("_SUCCESSFUL") || st.endsWith("_IN_PROGRESS"));
    const mem = s.atuMemoriesEnabled;
    untrack(() => {
      if (engaged) void r.bypassAtu().catch(() => {});
      if (mem) void r.setAtuMemoriesEnabled(false).catch(() => {});
    });
  });

  // ---- Display data for a slow station upload: kept on panadapters opened later ----
  createEffect(() => {
    if (!display || state.clientHandle == null) return;
    const ids = Object.values(state.status.panadapter)
      .filter((p) => p?.clientHandle === state.clientHandleInt)
      .map((p) => `${p.id}:${p.waterfallStreamId}`)
      .join(",");
    if (!ids) return;
    untrack(() => void applyDisplay().catch(() => {}));
  });

  // ---- TX delay floor on every radio ----
  // A TX profile, band change, reconnect or another client can bring a shorter TX delay back, so
  // the floor is checked whenever the radio reports its delays, not only when the radio is taken.
  // A TX port that keys an amplifier (TX1/TX2/TX3/ACC) with its own delay gets the floor on top
  // of it, so RF never starts before the amplifier is keyed.
  const [txFloor, setTxFloor] = createSignal(0);
  const txDelayWanted = () => {
    const floor = txFloor();
    if (!floor) return 0;
    const r = state.status.radio;
    const ports = [
      r.interlockTx1Enabled && r.interlockTx1DelayMs,
      r.interlockTx2Enabled && r.interlockTx2DelayMs,
      r.interlockTx3Enabled && r.interlockTx3DelayMs,
      r.interlockAccTxEnabled && r.interlockAccTxDelayMs,
    ].filter((v): v is number => typeof v === "number" && v > 0);
    return Math.min(100, Math.max(floor, ...ports.map((p) => p + floor)));
  };
  let txDelayTries: number[] = [];
  createEffect(() => {
    const want = txDelayWanted();
    const now = state.status.radio.interlockTxDelayMs;
    if (!want || !radio() || state.clientHandle == null || now === undefined || now >= want) return;
    untrack(() => {
      // At most 3 tries a minute, so a radio that refuses is not asked again and again.
      const t = Date.now();
      txDelayTries = txDelayTries.filter((x) => t - x < 60_000);
      if (txDelayTries.length >= 3) return;
      txDelayTries.push(t);
      void radio()?.setTxDelayMs(want).catch((e) => console.warn("[yc] tx delay", e));
    });
  });

  // ---- Low-latency receive audio ----
  // The browser's WebRTC jitter buffer adapts by itself and can grow to well over 100 ms. With
  // the option on it is asked to stay as small as it can (jitterBufferTarget 0; older Chrome:
  // playoutDelayHint). Off gives the browser its own choice back.
  const OPUS_FRAME_MS = 10;
  const [lowLatency, setLowLatency] = createSignal(false);
  let lowLatencyApplied = false;
  let jbLast: { delay: number; count: number } | undefined;
  createEffect(() => {
    const pc = peerConnection();
    const on = lowLatency();
    if (!pc) return;
    const apply = () => {
      let ok = false;
      for (const rcv of pc.getReceivers()) {
        if (rcv.track?.kind !== "audio") continue;
        const r = rcv as unknown as { jitterBufferTarget?: number | null; playoutDelayHint?: number | null };
        try {
          if ("jitterBufferTarget" in rcv) {
            r.jitterBufferTarget = on ? 0 : null;
            ok = on;
          } else if ("playoutDelayHint" in rcv) {
            r.playoutDelayHint = on ? 0 : null;
            ok = on;
          }
        } catch (e) {
          console.warn("[yc] jitter buffer", e);
        }
      }
      lowLatencyApplied = ok;
    };
    apply();
    pc.addEventListener("track", apply);
    onCleanup(() => pc.removeEventListener("track", apply));
  });
  // Output device delay, from an AudioContext on the same output (Bluetooth adds 150-250 ms).
  let outCtx: AudioContext | undefined;
  const outputLatencyMs = () => {
    try {
      outCtx ??= new AudioContext({ latencyHint: "interactive" });
      const out = (outCtx as AudioContext & { outputLatency?: number }).outputLatency;
      const ms = ((out ?? 0) + outCtx.baseLatency) * 1000;
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    } catch {
      return undefined;
    }
  };
  onCleanup(() => void outCtx?.close().catch(() => {}));

  // Paddle keying from YC Link: the radio's edge counter and the stuck-key guard.
  let cwKeyIndex = 0;
  let cwKeyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(cwKeyTimer));

  /** Slice n of SO2R (1 = the operator's, 2 = the second one). */
  function so2rSlice(n: 1 | 2) {
    const id = so2r && (n === 2 ? so2r.b : so2r.a);
    const st = id ? state.status.slice[id] : undefined;
    const c = id && st ? radio()?.slice(id) : undefined;
    if (!st || !c) throw new Error("SO2R is off in the console");
    return { st, c };
  }

  // ---------- SO2R on one radio (slice 1 = the operator's slice, slice 2 = a new one on its own panadapter) ----------
  function so2rStatus(): YcSo2rStatus | undefined {
    const s = so2r;
    if (!s) return undefined;
    const A = state.status.slice[s.a];
    const B = state.status.slice[s.b];
    return {
      focus: B?.isActive ? 2 : 1,
      tx: A?.isTransmitEnabled ? 1 : B?.isTransmitEnabled ? 2 : undefined,
      audio: s.audio,
      slices: [A, B].map((x) => ({ freqMHz: x?.frequencyMHz, mode: x?.mode, open: !!x })),
    };
  }
  /** Transmitting now: PTT, a voice message, or the radio keyed (CW from the keyer included). */
  const busyTx = () =>
    keyed || !!voice || !!state.status.radio.mox || state.status.radio.interlockState === "TRANSMITTING" || state.status.radio.interlockState === "PTT_REQUESTED";

  async function setAntennas(c: SliceController | undefined, ant: YcSo2rAntennas | undefined, name: string) {
    const failed: string[] = [];
    if (!c || !ant) return failed;
    if (ant.rx && RX_PORTS.includes(ant.rx)) await c.setRxAntenna(ant.rx).catch(() => failed.push(`${name} RX antenna ${ant.rx}`));
    if (ant.tx && TX_PORTS.includes(ant.tx)) await c.setTxAntenna(ant.tx).catch(() => failed.push(`${name} TX antenna ${ant.tx}`));
    return failed;
  }

  /** Slice pan and mute for the headphone mode and the focus. */
  async function applyAudio() {
    const s = so2r;
    const r = radio();
    if (!s || !r) return;
    const focus = so2rStatus()?.focus ?? 1;
    const hear = s.audio === "stereo" ? [true, true] : (s.audio === "focus") === (focus === 1) ? [true, false] : [false, true];
    const pans = s.audio === "stereo" ? [0, 100] : [50, 50];
    for (const [i, id] of [s.a, s.b].entries()) {
      const st = state.status.slice[id];
      const c = st ? r.slice(id) : undefined;
      if (!c) continue;
      if (st.audioPan !== pans[i]) await c.setAudioPan(pans[i]).catch(() => {});
      if (st.isMuted !== !hear[i]) await c.setMute(!hear[i]).catch(() => {});
    }
  }

  async function so2rOff(): Promise<string[]> {
    const s = so2r;
    const r = radio();
    so2r = undefined;
    setSo2rOn(false);
    if (!s || !r) return [];
    const failed: string[] = [];
    // Normally slice 1 stays; if the operator closed it in SolidSDR, slice 2 stays instead.
    const keepId = state.status.slice[s.a] ? s.a : s.b;
    const keep = state.status.slice[keepId] ? r.slice(keepId) : undefined;
    if (keep) {
      await keep.setMute(false).catch(() => {});
      await keep.setAudioPan(keepId === s.a ? s.aPan ?? 50 : 50).catch(() => {});
      if (keepId === s.a) failed.push(...(await setAntennas(keep, s.aAnt, "slice 1")));
      await keep.setActive(true).catch(() => {});
      await keep.enableTransmit(true).catch(() => failed.push("transmit"));
    }
    const dropPan = keepId === s.a ? s.panB : state.status.slice[s.a]?.panadapterStreamId;
    if (dropPan && state.status.panadapter[dropPan]) await radio()?.panadapter(dropPan)?.close().catch(() => failed.push("closing the second panadapter"));
    else if (state.status.slice[s.b] && keepId !== s.b) await r.slice(s.b)?.close().catch(() => {});
    return failed;
  }

  /**
   * SO2R: moves transmit to the focused slice (or to target). abort = the operator sends from the focused window
   * now, so a message still going out on the other slice stops first (like N1MM); otherwise it
   * waits until the radio is quiet.
   */
  async function txToFocus(abort: boolean, target?: 1 | 2) {
    const st = so2rStatus();
    const s = so2r;
    const want = target === 1 || target === 2 ? target : st?.focus;
    if (!st || !s || st.tx === want || keyed || voice) return;
    if (busyTx()) {
      if (!abort) return;
      await radio()?.cwx().clearBuffer().catch(() => {});
      for (let i = 0; i < 15 && busyTx(); i++) await new Promise((ok) => setTimeout(ok, 100));
      if (busyTx()) throw new Error("The other radio is still transmitting");
    }
    await radio()?.slice(want === 2 ? s.b : s.a)?.enableTransmit(true);
  }

  // SO2R: the headphones follow the focus ("focus" and "other" modes), and transmit follows it
  // once the radio has been quiet for 1.5 s (CW break-in drops TX between characters).
  let lastFocus: 1 | 2 | undefined;
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    if (!so2rOn()) {
      lastFocus = undefined;
      clearTimeout(followTimer);
      return;
    }
    const st = so2rStatus();
    const busy = busyTx();
    if (!st) return;
    untrack(() => {
      if (st.focus !== lastFocus) {
        lastFocus = st.focus;
        void applyAudio();
      }
      clearTimeout(followTimer);
      if (!busy && st.tx !== st.focus) followTimer = setTimeout(() => void txToFocus(false).catch((e) => console.warn("[yc] so2r tx follow", e)), 1500);
    });
  });
  onCleanup(() => clearTimeout(followTimer));

  /** Zooms the panadapter so both SPLIT slices show: about 50 kHz on SSB, 30 kHz on CW. */
  async function zoomForSplit(panId: string | undefined, rxMHz: number, txMHz: number, mode: string) {
    const pan = panId ? radio()?.panadapter(panId) : undefined;
    if (!pan) return;
    const span = Math.abs(txMHz - rxMHz);
    const want = Math.max(/^CW/i.test(mode) ? 0.03 : 0.05, span * 1.6);
    try {
      await pan.setBandwidth(want);
      await pan.setCenterFrequency((rxMHz + txMHz) / 2);
    } catch (e) {
      console.warn("[yc] split zoom", e);
    }
  }

  // ---- 11-09: SPLIT survives a band change ----
  // The radio keeps each band's slices: changing band closes the SPLIT pair and going back brings
  // both slices back as new slices, which SolidSDR no longer knew as a pair (no SPLIT, flags on
  // top of each other hiding the close button and the TX button). The pair is remembered per band
  // and put back together when two of this view's slices come back on the same frequencies.
  // Put back only after the operator was on another band in between (SPLIT switched off with
  // SolidSDR's own button also closes the TX slice, but the band stays).
  type LostSplit = { rxMHz: number; txMHz: number; mode?: string; at: number; left: boolean };
  const lostSplits = new Map<string, LostSplit>(); // band -> pair
  const [lostVer, setLostVer] = createSignal(0); // the map is not reactive: bumped on every change
  let splitSeen: { rxId: string; txId: string; band?: string; rxMHz: number; txMHz: number; mode?: string } | undefined;
  let splitOffAsked = 0; // the operator switched SPLIT off (console or SolidSDR): not a band change
  createEffect(() => {
    const pair = splitPair();
    if (pair) {
      const rx = state.status.slice[pair.rxId];
      const tx = state.status.slice[pair.txId];
      const pan = rx?.panadapterStreamId ? state.status.panadapter[rx.panadapterStreamId] : undefined;
      if (!rx || !tx) return;
      // 11-10: a band change can reach us as the panadapter's new band, or the receive slice on
      // the new band, a moment before the radio takes the pair away. That half-moved picture is
      // not kept: the pair stays remembered as it was on its own band, where it comes back.
      if (Math.abs(rx.frequencyMHz - tx.frequencyMHz) > 1) return;
      const prev = splitSeen;
      const stay = prev && prev.rxId === pair.rxId && prev.txId === pair.txId && Math.abs(prev.rxMHz - rx.frequencyMHz) < 1;
      const band = stay && prev.band ? prev.band : pan?.band;
      splitSeen = { ...pair, band, rxMHz: rx.frequencyMHz, txMHz: tx.frequencyMHz, mode: rx.mode };
      return;
    }
    const was = splitSeen;
    splitSeen = undefined;
    // Gone because the slices went away (band change), not because SPLIT was switched off.
    if (!was?.band || Date.now() - splitOffAsked < 5000) return;
    lostSplits.set(was.band, { rxMHz: was.rxMHz, txMHz: was.txMHz, mode: was.mode, at: Date.now(), left: false });
    untrack(() => setLostVer((v) => v + 1));
  });
  createEffect(() => {
    const s = activeSlice()?.state;
    const band = s?.panadapterStreamId ? state.status.panadapter[s.panadapterStreamId]?.band : undefined;
    if (!band) return;
    untrack(() => {
      let moved = false;
      for (const [b, lost] of lostSplits) if (b !== band && !lost.left) moved = lost.left = true;
      if (moved) setLostVer((v) => v + 1);
    });
  });
  createEffect(() => {
    lostVer();
    if (splitPair() || !lostSplits.size || state.clientHandle == null) return;
    const own = Object.values(state.status.slice).filter((x) => x && x.clientHandle === state.clientHandleInt);
    if (own.length < 2) return;
    const near = (a: number, b: number) => Math.abs(a - b) < 5e-6; // 5 Hz
    // 11-10: the frequencies, modes and panadapters are read here, tracked, so a slice that comes
    // back first and gets its frequency or mode a moment later is still matched.
    const found: { band: string; rx: (typeof own)[number]; tx: (typeof own)[number] }[] = [];
    for (const [band, lost] of lostSplits) {
      if (!lost.left) continue;
      const rx = own.find((x) => near(x.frequencyMHz, lost.rxMHz) && (!lost.mode || x.mode === lost.mode));
      const tx = own.find((x) => x !== rx && near(x.frequencyMHz, lost.txMHz) && x.panadapterStreamId === rx?.panadapterStreamId);
      if (rx && tx) found.push({ band, rx, tx });
    }
    untrack(() => {
      for (const [band, lost] of lostSplits) if (Date.now() - lost.at > 6 * 3600_000) lostSplits.delete(band);
      for (const { band, rx, tx } of found) {
        if (!lostSplits.has(band)) continue;
        lostSplits.delete(band);
        setRuntime("split", rx.id, { child: tx.id, parent: null });
        setRuntime("split", tx.id, { child: null, parent: rx.id });
        const r = radio();
        // TX goes back to the SPLIT slice (unless the radio is on the air), which stays muted.
        if (!busyTx() && !tx.isTransmitEnabled) void r?.slice(tx.id)?.enableTransmit(true).catch(() => {});
        if (!tx.isMuted) void r?.slice(tx.id)?.setMute(true).catch(() => {});
        if (!rx.isActive) void r?.slice(rx.id)?.setActive(true).catch(() => {});
        break;
      }
    });
  });

  // ---- 11-13: closing the slice that had TX gives TX back to the slice that stays ----
  // The radio leaves the view with no TX slice when the TX slice is closed (the second slice's X,
  // the SPLIT slice, the SO2R slice). TX goes to the active slice of this view (else one on the
  // same panadapter, else the first one). TX switched off on a slice that stays open is left as is.
  // 11-16: a band change too. The radio brings the new band back with that band's slices (new ids,
  // or the same id with TX off as the band was left, often by another operator): the view then had
  // no TX slice, which looked like TX switched off by hand. TX lost within 3 s of a band change of
  // this view is always given back (an operator still sees the TX button and can switch it off).
  let txSeen: { id: string; pan?: string; handle: number | null } | undefined;
  let txBackTimer: ReturnType<typeof setTimeout> | undefined;
  let txLost: { was: NonNullable<typeof txSeen>; at: number } | undefined; // TX gone, slice still there
  let bandSeen: string | undefined;
  let bandAt = 0;
  const BAND_TX_MS = 3000;
  const ownSlices = () =>
    Object.values(state.status.slice).filter((x) => x && x.clientHandle === state.clientHandleInt);
  const giveTxBack = (was: NonNullable<typeof txSeen>, tries: number, band = false) => {
    txBackTimer = undefined;
    if (state.clientHandleInt !== was.handle || (!band && state.status.slice[was.id])) return;
    if (band && so2r) return; // SO2R moves TX between its two slices itself
    const own = ownSlices();
    if (!own.length || own.some((x) => x.isTransmitEnabled)) return;
    // On the air (a closing click during PTT or a CW message): wait for the radio to go back to RX.
    if (busyTx()) {
      if (tries < 20) txBackTimer = setTimeout(() => giveTxBack(was, tries + 1, band), 500);
      return;
    }
    const to = own.find((x) => x.isActive) ?? own.find((x) => x.panadapterStreamId === was.pan) ?? own[0];
    void radio()?.slice(to.id)?.enableTransmit(true).catch((e) => console.warn("[yc] tx back", e));
    // After a band change the radio may still be putting the band's slices in place: check again.
    if (band && tries < 3) txBackTimer = setTimeout(() => giveTxBack(was, tries + 1, band), 1500);
  };
  const txBackLater = (was: NonNullable<typeof txSeen>, ms: number, band: boolean) => {
    clearTimeout(txBackTimer);
    txBackTimer = setTimeout(() => giveTxBack(was, 0, band), ms);
  };
  createEffect(() => {
    if (state.clientHandle == null) {
      txSeen = txLost = undefined;
      return;
    }
    const tx = ownSlices().find((x) => x.isTransmitEnabled);
    if (tx) {
      txSeen = { id: tx.id, pan: tx.panadapterStreamId, handle: state.clientHandleInt };
      txLost = undefined;
      return;
    }
    const was = txSeen;
    txSeen = undefined;
    if (!was) return;
    untrack(() => {
      if (state.status.slice[was.id]) {
        // TX off on a slice that stays: by hand, unless the band is changing (seen before or after).
        txLost = { was, at: Date.now() };
        if (Date.now() - bandAt < BAND_TX_MS) txBackLater(was, 800, true);
        return;
      }
      // A moment first: SolidSDR's SPLIT off, a band change or the radio may hand TX over themselves.
      txBackLater(was, 400, false);
    });
  });
  createEffect(() => {
    const s = activeSlice()?.state;
    const band = s?.panadapterStreamId ? state.status.panadapter[s.panadapterStreamId]?.band : undefined;
    if (!band || band === bandSeen) return;
    const first = bandSeen === undefined;
    bandSeen = band;
    if (first) return;
    bandAt = Date.now();
    untrack(() => {
      const lost = txLost;
      if (lost && bandAt - lost.at < BAND_TX_MS) txBackLater(lost.was, 800, true);
    });
  });
  onCleanup(() => clearTimeout(txBackTimer));

  // ---- 11-09: DAX never on in SSB or any voice mode ----
  // DAX is the radio's transmit audio from the PC; the console switches it on only for Digital
  // (DIGU/DIGL). Found on while the transmit slice is in another mode (a tap on a phone, a MIDI
  // button, a profile), it goes off again. The gateway also refuses switching it on there.
  let daxTimer: ReturnType<typeof setTimeout> | undefined;
  const daxBad = () => {
    const m = txSliceState()?.mode;
    return !!state.status.radio.daxEnabled && !!m && !/^(DIGU|DIGL|RTTY)$/i.test(m);
  };
  createEffect(() => {
    if (!radio() || state.clientHandle == null || !daxBad()) return;
    untrack(() => {
      if (daxTimer) return;
      // A short wait first: Digital going back to SSB switches DAX off itself, after its MIC profile.
      daxTimer = setTimeout(() => {
        daxTimer = undefined;
        if (daxBad()) void radio()?.setDaxEnabled(false).catch((e) => console.warn("[yc] dax off", e));
      }, 1500);
    });
  });
  onCleanup(() => clearTimeout(daxTimer));

  // SPLIT: TX follows RX tuning (keeps the offset); the −/+ nudges move only TX.
  let lastRx: number | undefined;
  let lastTx: number | undefined;
  let lastPair: string | undefined;
  createEffect(() => {
    const pair = splitPair();
    const key = pair ? `${pair.rxId}:${pair.txId}` : undefined;
    if (key !== lastPair) {
      lastPair = key;
      lastRx = lastTx = undefined;
    }
    if (!pair) return;
    const rx = state.status.slice[pair.rxId]?.frequencyMHz;
    const tx = state.status.slice[pair.txId]?.frequencyMHz;
    if (rx === undefined || tx === undefined) return;
    const rxMoved = lastRx !== undefined && Math.abs(rx - lastRx) > 1e-7;
    const txMoved = lastTx !== undefined && Math.abs(tx - lastTx) > 1e-7;
    if (rxMoved && !txMoved && lastTx !== undefined) {
      const next = lastTx + (rx - lastRx!);
      lastRx = rx;
      lastTx = next;
      void radio()?.slice(pair.txId)?.setFrequency(next, false).catch((e) => console.warn("[yc] split follow", e));
    } else {
      lastRx = rx;
      lastTx = tx;
    }
    // Only slice moves trigger a re-fit, never the operator dragging the panadapter.
    const txNow = lastTx!;
    if (rxMoved || txMoved) untrack(() => keepSplitInView(pair.rxId, rx, txNow));
  });

  /** Widens and re-centres the panadapter only when a SPLIT slice would leave the view. */
  let fitTimer: ReturnType<typeof setTimeout> | undefined;
  function keepSplitInView(rxId: string, rxMHz: number, txMHz: number) {
    const panId = state.status.slice[rxId]?.panadapterStreamId;
    const pan = panId ? state.status.panadapter[panId] : undefined;
    if (!pan?.bandwidthMHz) return;
    const margin = pan.bandwidthMHz * 0.1;
    const lo = pan.centerFrequencyMHz - pan.bandwidthMHz / 2 + margin;
    const hi = pan.centerFrequencyMHz + pan.bandwidthMHz / 2 - margin;
    if (Math.min(rxMHz, txMHz) >= lo && Math.max(rxMHz, txMHz) <= hi) return;
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => {
      const ctrl = radio()?.panadapter(panId!);
      if (!ctrl) return;
      const want = Math.max(pan.bandwidthMHz, Math.abs(txMHz - rxMHz) * 1.6);
      void (async () => {
        if (want > pan.bandwidthMHz + 1e-6) await ctrl.setBandwidth(want);
        await ctrl.setCenterFrequency((rxMHz + txMHz) / 2);
      })().catch((e) => console.warn("[yc] split view", e));
    }, 300);
  }
  onCleanup(() => clearTimeout(fitTimer));

  const isPtt = (e: KeyboardEvent) => !!config.pttCode && e.code === config.pttCode;
  const onKeyDown = (e: KeyboardEvent) => {
    if (isPtt(e)) {
      e.preventDefault();
      if (!e.repeat) void ptt(true);
      return;
    }
    if (config.onKey?.(e)) e.preventDefault();
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (isPtt(e)) {
      e.preventDefault();
      void ptt(false);
    }
  };
  const release = () => void ptt(false);
  const onVisibility = () => document.hidden && release();
  const onSpotClick = (e: Event) => {
    const d = (e as CustomEvent<{ callsign: string; freqMHz: number }>).detail;
    if (d?.callsign) config.onSpot?.(d.callsign, d.freqMHz);
  };

  onMount(() => {
    window.ycBridge = bridge;
    window.addEventListener("yc-spot", onSpotClick);
    // Mouse-wheel tuning was off by default before; switch it on once for everyone.
    try {
      if (!localStorage.getItem("yc_wheel_on")) {
        if (!preferences.mousewheelTuning) setPreferences("mousewheelTuning", true);
        localStorage.setItem("yc_wheel_on", "1");
      }
    } catch {}
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    document.addEventListener("visibilitychange", onVisibility);
  });
  onCleanup(() => {
    release();
    if (window.ycBridge === bridge) delete window.ycBridge;
    window.removeEventListener("yc-spot", onSpotClick);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", release);
    window.removeEventListener("pagehide", release);
    document.removeEventListener("visibilitychange", onVisibility);
  });

  return null;
}

import type { RemoteTxGain } from "./remote-tx-gain";

// Youth Console voice messages: the remote audio TX graph the bridge plays them into.
// AudioProvider sets it while this client has a remote audio TX stream.
let txGain: RemoteTxGain | undefined;

export const setYcTxGain = (g: RemoteTxGain | undefined) => {
  txGain = g;
};
export const ycTxGain = () => txGain;

/** Modes a voice message may be sent in. */
export const VOICE_MODES = [
  "USB",
  "LSB",
  "AM",
  "SAM",
  "FM",
  "NFM",
  "DFM",
  "DSB",
];

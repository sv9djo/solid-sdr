import { createSignal } from "solid-js";

// Youth Console 7.2.2: iPhone and iPad play the receive audio only after a tap inside SolidSDR
// (the "Take radio" tap is in the console page, which does not count for this frame). While the
// browser holds the audio back, SolidSDR shows a "Tap for audio" button.
const [blocked, setBlocked] = createSignal(false);
let player: (() => void) | undefined;

/** The current receive audio element's play(), or undefined when there is none. */
export function ycSetAudioPlayer(play: (() => void) | undefined) {
  player = play;
  if (!play) setBlocked(false);
}

export const ycAudioBlocked = blocked;
export const ycSetAudioBlocked = setBlocked;

/** Starts the receive audio; call it from a tap or click. */
export function ycUnlockAudio() {
  player?.();
}

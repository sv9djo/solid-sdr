import { Show } from "solid-js";
import { ycAudioBlocked, ycUnlockAudio } from "~/lib/yc-audio";

/** Youth Console 7.2.2: shown while the browser holds the receive audio back (iPhone, iPad). */
export function YcTapForAudio() {
  return (
    <Show when={ycAudioBlocked()}>
      <button
        type="button"
        class="fixed left-1/2 top-1/3 z-50 -translate-x-1/2 rounded-full bg-primary px-6 py-4 text-lg font-semibold text-primary-foreground shadow-lg"
        onClick={() => ycUnlockAudio()}
      >
        🔊 Tap for audio
      </button>
    </Show>
  );
}

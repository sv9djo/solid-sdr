import { createSignal } from "solid-js";

// Youth Console v8: panadapter resolution for slow uploads. The radio sends one FFT bin per
// panadapter pixel (and the waterfall follows), so asking for a fraction of the pixels cuts the
// display data the station uploads by that much; the canvas stretches the bins to fit.
const [scale, setScale] = createSignal(1);

/** Share of the panadapter's pixels the radio sends bins for (0.25..1). */
export const ycPanScale = scale;
export const ycSetPanScale = (v: number) => setScale(Number.isFinite(v) ? Math.min(1, Math.max(0.25, v)) : 1);

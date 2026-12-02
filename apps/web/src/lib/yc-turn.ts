import { createSignal } from "solid-js";

// Youth Console: TURN relay credentials from the console (short-lived, per operator), so the
// audio still works from networks that block UDP. Without the console, or with TURN off, the
// list stays empty and SolidSDR works as before.
let servers: RTCIceServer[] = [];
const [ready, setReady] = createSignal(false);

async function load() {
  try {
    const r = await fetch("/yc/api/turn", { credentials: "same-origin" });
    const j = r.ok ? await r.json() : null;
    if (Array.isArray(j?.iceServers)) servers = j.iceServers;
  } catch {
    // no console: plain SolidSDR
  }
  setReady(true);
}
load();
setTimeout(() => setReady(true), 3000);
// Fresh credentials for the next connection (they last 24 h; a running call keeps its relay).
setInterval(load, 60 * 60 * 1000);

export const ycIceReady = ready;
/** Read when a connection starts; not reactive, so new credentials never drop a running call. */
export const ycIceServers = () => servers;

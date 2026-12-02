import { createSignal } from "solid-js";

// Behind the Youth Console gateway, operators (everyone but the admin) do not
// get station-wide settings. The SolidSDR server blocks those commands for
// them; this only hides the controls they cannot use. Without the gateway the
// request fails and nothing is hidden.
const [restricted, setRestricted] = createSignal(false);
// Operators without the QRO privilege keep mic input PC and TX profile "Default".
const [limited, setLimited] = createSignal(false);

fetch("/yc/api/me", { credentials: "same-origin" })
  .then((r) => (r.ok ? r.json() : null))
  .then((me) => {
    const operator = Boolean(me?.user) && me.user.role !== "admin";
    setRestricted(operator);
    setLimited(operator && me?.rights?.privilege !== "qro");
  })
  .catch(() => {});

export const ycRestricted = restricted;

/**
 * SolidSDR runs inside the Youth Console page (its frame): the console takes and leaves the
 * radio, so SolidSDR's own Disconnect button is hidden there (it dropped the radio and showed
 * the radio list).
 */
export const ycInConsole = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true; // a cross-origin parent also counts as embedded
  }
})();
export const ycLimited = limited;

/** Settings tabs an operator does not see. */
export const ycAdminTabs = new Set([
  "radio",
  "multiflex",
  "waveform",
  "profiles",
  "import-export",
]);

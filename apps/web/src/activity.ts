// When the person last used this window. Requests made long after that are the app's own polling, which must
// not keep an idle session alive on the server (it would defeat the inactivity lock).
const backgroundAfterMs = 60_000;
// Pin and its Administration console share one session, so work in either keeps the other from locking.
const shareEveryMs = 15_000;
let lastInput = Date.now();
let lastShared = 0;
let tracking = false;
let channel: BroadcastChannel | undefined;

export function trackActivity() {
  if (tracking) return;
  tracking = true;
  channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('pin-activity') : undefined;
  channel?.addEventListener('message', () => (lastInput = Date.now()));
  const mark = () => {
    lastInput = Date.now();
    if (lastInput - lastShared < shareEveryMs) return;
    lastShared = lastInput;
    channel?.postMessage('active');
  };
  for (const name of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
    window.addEventListener(name, mark, { capture: true, passive: true });
}

export const idleForMs = () => Date.now() - lastInput;
export const isBackground = () => idleForMs() > backgroundAfterMs;
/** A fresh sign-in counts as activity. */
export const markActive = () => {
  lastInput = Date.now();
};

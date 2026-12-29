// Which workspace this browser tab works in. No React imports, so api.ts can use it.
//
// The browser session is one HttpOnly cookie shared by every tab, and a workspace switch or a sign-in in one tab
// replaces it for all of them. So each tab keeps its own workspace (sessionStorage is per tab), sends it with every
// request (`X-Pin-Workspace`, for the server to refuse a mismatch), and when another tab changes the shared
// session it stops and asks, instead of silently acting on another workspace or as another person.

export interface TabBinding {
  workspace: string;
  /** The person, stable across their workspace memberships. */
  person: string;
  name?: string;
}
export type TabState = 'ok' | 'paused' | 'conflict';

export const workspaceHeader = 'X-Pin-Workspace';
/** The error code the server answers with when the header names another workspace than the session's. */
export const mismatchCode = 'PIN_WORKSPACE_MISMATCH';
const storageKey = 'pin-tab-workspace';
const channelName = 'pin-session';
const pauseMs = 15_000;

class TabWorkspace {
  private state: TabState = 'ok';
  private readonly listeners = new Set<() => void>();
  private readonly channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName) : undefined;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  /** Kept in memory too: without storage the tab still checks its workspace while it stays open. */
  private memory?: TabBinding;
  /** Re-reads whose session the cookie holds now; installed by the signed-in view. */
  verify?: () => void;

  constructor() {
    this.channel?.addEventListener('message', event => this.onMessage(event.data));
  }

  get kind() {
    return this.state;
  }

  get binding(): TabBinding | undefined {
    try {
      const value = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      if (value && typeof value.workspace === 'string' && typeof value.person === 'string') return value;
    } catch {
      // Storage unavailable or unreadable: fall back to memory.
    }
    return this.memory;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The session's identity as the server reports it. A new tab adopts it; a bound tab must match it. */
  observe(current: TabBinding) {
    const bound = this.binding;
    if (!bound) this.store(current);
    else if (bound.workspace !== current.workspace || bound.person !== current.person) return this.set('conflict');
    else if (current.name && bound.name !== current.name) this.store({ ...bound, name: current.name });
    this.set('ok');
  }

  /** Before this tab changes the shared session: other tabs hold their writes until it has settled. */
  changing() {
    this.channel?.postMessage('changing');
  }

  /** This tab changed the shared session (sign-in, switch, hand-off): bind to `next`, or to the next identity seen. */
  adopt(next?: TabBinding) {
    if (next) this.store(next);
    else this.clear();
    this.set('ok');
    this.settled();
  }

  /** The shared session may have changed (or a change failed): other tabs check it again. */
  settled() {
    this.channel?.postMessage('changed');
  }

  markConflict() {
    this.set('conflict');
  }

  /** Refuses a write while this tab may not be talking to its own workspace. Sign-in routes stay open. */
  guard(method: string, path: string) {
    if (this.state === 'ok' || method === 'GET' || /\/api\/v1\/auth\//.test(path)) return;
    throw new Error(
      this.state === 'paused'
        ? 'Another Pin tab is changing the workspace or account of this browser. Try again in a moment.'
        : 'This tab is no longer connected to its workspace. Choose how to continue first.',
    );
  }

  /** The workspace to send. Not on sign-in routes or on the reads that find out where the session now is. */
  header(path: string) {
    if (/\/api\/v1\/(auth\/|me$|me\/workspaces$)/.test(path)) return undefined;
    return this.binding?.workspace;
  }

  private onMessage(data: unknown) {
    clearTimeout(this.pauseTimer);
    if (data === 'changing') {
      this.set('paused');
      // A tab that closed mid-change never says it settled; check anyway.
      this.pauseTimer = setTimeout(() => this.recheck(), pauseMs);
    } else if (data === 'changed') this.recheck();
  }

  private recheck() {
    if (this.verify) this.verify();
    else if (this.state === 'paused') this.set('ok');
  }

  private set(state: TabState) {
    if (state === this.state) return;
    this.state = state;
    this.listeners.forEach(listener => listener());
  }

  private store(binding: TabBinding) {
    this.memory = binding;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(binding));
    } catch {
      // Memory still holds it.
    }
  }

  private clear() {
    this.memory = undefined;
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      // Nothing stored.
    }
  }
}

export const tabWorkspace = new TabWorkspace();

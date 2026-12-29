import { useEffect, useState, type ReactNode } from 'react';
import { message, PinApi, type Profile } from '../api';
import { tabWorkspace } from '../tabWorkspace';

const handoffParam = 'pin_handoff';

interface LinkAccount {
  name: string;
  username?: string;
  workspace: string;
}
type Pending = { code: string; link?: LinkAccount; current?: { name: string; workspace: string } };

/**
 * A hand-off link (`?pin_handoff=`, from "Administration console" in the Mac app) signs this browser in as the
 * person who created it. Someone else's link would put this person to work in that account, so the code is never
 * redeemed on load: it is removed from the address and the person confirms first, seeing which account the link
 * signs in to (when the server can tell) and which sign-in it would replace. The console loads afterwards.
 */
export function HandoffGate({ base, children }: { base: string; children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null | undefined>(() => (codeInAddress() ? undefined : null));
  useEffect(() => {
    if (pending !== undefined) return;
    const code = takeCode();
    if (!code) return setPending(null);
    void describe(base, code).then(setPending);
  }, []);
  if (pending === undefined) return null;
  if (pending === null) return <>{children}</>;
  return <HandoffConfirm base={base} pending={pending} onDone={() => setPending(null)} />;
}

function HandoffConfirm({ base, pending, onDone }: { base: string; pending: Pending; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { link, current } = pending;
  async function redeem() {
    setBusy(true);
    setError('');
    try {
      await new PinApi('', base).post('/auth/handoff/redeem', { code: pending.code });
      // This tab now works as the link's account; other tabs of this browser stop and ask.
      tabWorkspace.adopt();
      onDone();
    } catch (failure) {
      setError(message(failure));
      setBusy(false);
    }
  }
  const who = link ? `${link.name}${link.username ? ` (${link.username})` : ''}` : undefined;
  return (
    <div className="console-signed-out handoff-confirm" role="alertdialog" aria-labelledby="handoff-title">
      <h1 id="handoff-title">Sign in with this link?</h1>
      {link ? (
        <p>
          This link signs this browser in as <strong>{who}</strong> in <strong>{link.workspace}</strong>.
        </p>
      ) : (
        <p>This link signs this browser in as the person who created it in the Pin app.</p>
      )}
      <p>
        Continue only if you just opened the Administration console from your own Pin app. A link someone else sent you
        would sign you in to their account, and what you do would be recorded as theirs.
      </p>
      {current && (
        <p>
          This browser is signed in as <strong>{current.name}</strong> in <strong>{current.workspace}</strong>.
          Continuing replaces that sign-in in every Pin tab of this browser.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="button-row">
        <button className="secondary" autoFocus disabled={busy} onClick={onDone}>
          {current ? `Stay Signed In as ${current.name}` : 'Don’t Sign In'}
        </button>
        {!error && (
          <button className="primary" disabled={busy} onClick={() => void redeem()}>
            {current ? `Switch to ${who ?? 'the Link’s Account'}` : `Sign In${who ? ` as ${who}` : ''}`}
          </button>
        )}
      </div>
    </div>
  );
}

/** Who the link and the current session belong to. Neither lookup spends the code. */
async function describe(base: string, code: string): Promise<Pending> {
  const api = new PinApi('', base);
  const me = await api.get<Profile>('/me').catch(() => undefined);
  const current = me && {
    name: me.actor.name,
    workspace: await api.get<{ workspaces: { name: string; current: boolean }[] }>('/me/workspaces').then(
      r => r.workspaces.find(w => w.current)?.name ?? me.actor.workspace,
      () => me.actor.workspace,
    ),
  };
  return { code, link: await inspect(base, code), current };
}

/**
 * Asks the server which account the code signs in to, without spending it. The route is not in the pinned API
 * schema yet (see the report for the server change); until it exists this returns nothing and the screen says so.
 */
async function inspect(base: string, code: string): Promise<LinkAccount | undefined> {
  try {
    const response = await fetch(`${base || window.location.origin}/api/v1/auth/handoff/inspect`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Pin-CSRF': '1', 'X-Pin-Session': 'cookie' },
      body: JSON.stringify({ code }),
    });
    if (!response.ok) return undefined;
    const body = await response.json();
    const name = body?.person?.name;
    const workspace = body?.workspace?.name ?? body?.workspace?.id;
    if (typeof name !== 'string' || typeof workspace !== 'string') return undefined;
    return { name, workspace, username: typeof body.person.username === 'string' ? body.person.username : undefined };
  } catch {
    return undefined;
  }
}

const codeInAddress = () => new URLSearchParams(window.location.search).has(handoffParam);

/** Reads the code and removes it from the address and history at once, before anything else runs. */
function takeCode() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get(handoffParam) ?? '';
  params.delete(handoffParam);
  const query = params.toString();
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
  );
  return code;
}

import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import { ModalBackdrop } from './modal';
import { tabWorkspace, type TabBinding } from './tabWorkspace';
import type { SessionIdentity } from './useTabBinding';
import './agents/agent-sheet.css';

interface Props {
  api: PinApi;
  bound?: TabBinding;
  current?: SessionIdentity;
  /** Reads the shared session again (the server refused a request before this tab knew why). */
  onCheck: () => Promise<void>;
  /** This tab now follows the shared session: start the view again there. */
  onContinue: () => void;
  /** The browser is back on this tab's workspace. */
  onRestored: () => void;
  /** Leave this tab on the sign-in screen. */
  onSignIn: () => void;
}

/**
 * Shown when another tab switched this browser's shared session to another workspace or person. The tab keeps its
 * workspace and stops; nothing goes anywhere until the person chooses. Unsent input behind the sheet is kept.
 */
export function WorkspaceConflict({ api, bound, current, onCheck, onContinue, onRestored, onSignIn }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // `current` is what this tab saw last. A refused request opens the sheet without a fresh look (the tab missed the
  // other tab's message), so it can still name this tab's own workspace: read the session again and trust only that.
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    onCheck().then(
      () => setChecked(true),
      failure => setError(message(failure)),
    );
  }, []);
  const session = checked ? current : undefined;
  const waiting = !checked && !error;
  const here = bound?.name ?? bound?.workspace ?? 'its workspace';
  const now = session?.binding.name ?? session?.binding.workspace ?? 'another workspace';
  const samePerson = !!session && session.binding.person === bound?.person;
  const canGoBack = samePerson && session.workspaces.some(w => w.id === bound?.workspace);

  async function goBack() {
    setBusy(true);
    setError('');
    tabWorkspace.changing();
    try {
      await api.post('/auth/switch-workspace', { workspace: bound!.workspace });
      tabWorkspace.adopt(bound);
      onRestored();
    } catch (failure) {
      tabWorkspace.settled();
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }
  function continueThere() {
    tabWorkspace.adopt(session!.binding);
    onContinue();
  }

  return (
    <ModalBackdrop className="agent-sheet-backdrop">
      <div
        className="agent-sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="tab-conflict-title"
        aria-describedby="tab-conflict-body"
      >
        <header className="agent-sheet-head">
          <h2 id="tab-conflict-title">This tab is paused</h2>
        </header>
        <div className="agent-sheet-body" id="tab-conflict-body">
          <p>
            This tab works in <strong>{here}</strong>. In another tab or window, this browser was{' '}
            {samePerson || !session ? (
              <>
                switched to <strong>{now}</strong>.
              </>
            ) : (
              <>
                signed in as <strong>{session.personName}</strong> in <strong>{now}</strong>.
              </>
            )}
          </p>
          <p>
            Pin stopped this tab so that nothing you approve, sign or send here goes to {now} by mistake. What you typed
            here is kept while you decide.
          </p>
          {canGoBack && (
            <p className="caption">
              Switching back moves this browser back to {here}. Other Pin tabs working in {now} then stop the same way.
            </p>
          )}
          <p className="error" role="alert" hidden={!error}>
            {error}
          </p>
        </div>
        <footer className="agent-sheet-foot">
          {session && (
            <button type="button" className="secondary" disabled={busy} onClick={continueThere}>
              {samePerson ? `Continue in ${now}` : `Continue as ${session.personName}`}
            </button>
          )}
          {canGoBack ? (
            <button type="button" className="primary" disabled={busy} onClick={() => void goBack()}>
              {busy ? 'Switching…' : `Switch Back to ${here}`}
            </button>
          ) : (
            <button type="button" className="primary" disabled={busy || waiting} onClick={onSignIn}>
              Sign In Again
            </button>
          )}
        </footer>
      </div>
    </ModalBackdrop>
  );
}

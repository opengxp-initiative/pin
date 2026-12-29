import { useEffect } from 'react';
import { PinApi } from '../api';
import { trackActivity } from '../activity';
import { useSession } from '../useSession';
import { useWorkspace } from '../useWorkspace';
import { ActingIn, useTabBinding } from '../useTabBinding';
import { WorkspaceConflict } from '../WorkspaceConflict';
import { AdminConsole } from './AdminConsole';
import { HandoffGate } from './HandoffConfirm';
import './console.css';

/**
 * Root of the console, a browser tab of its own (the Mac app opens it in the default browser too). The tab shares
 * the browser's cookie session with Pin; without one, signing in to Pin brings the person back here.
 */
export function WebConsole() {
  useConsoleDocument();
  // From the Mac app: a one-time code may sign this browser in, after the person confirms it.
  return (
    <HandoffGate base={localStorage.getItem('pin-service') || ''}>
      <SignedInConsole />
    </HandoffGate>
  );
}

function SignedInConsole() {
  const { session, api, signOut, login, endSession } = useSession(localStorage.getItem('pin-service') || '');
  // The console opens from Pin in its own tab; going back focuses that tab when it is still open.
  const openPin = () => (window.opener ? window.opener.focus() : window.location.assign(window.location.pathname));
  if (session === undefined) return null;
  if (!session) return <SignedOut onOpenPin={signInAndReturn} />;
  return (
    <ConsoleWorkspace
      key={session.key}
      api={api}
      onOpenPin={openPin}
      onSignOut={() => void signOut()}
      onRestart={() => login({})}
      onSignIn={() => endSession()}
    />
  );
}

interface WorkspaceProps {
  api: PinApi;
  onOpenPin: () => void;
  onSignOut: () => void;
  onRestart: () => void;
  onSignIn: () => void;
}

// The console shares the browser's cookie with Pin's tabs, so it keeps its own workspace the same way they do.
function ConsoleWorkspace({ api, onOpenPin, onSignOut, onRestart, onSignIn }: WorkspaceProps) {
  const state = useWorkspace(api);
  const tab = useTabBinding(api, state.profile);
  return (
    <ActingIn.Provider value={tab.actingIn}>
      <AdminConsole api={api} state={state} onOpenPin={onOpenPin} onSignOut={onSignOut} />
      {tab.conflict && (
        <WorkspaceConflict
          api={api}
          bound={tab.bound}
          current={tab.current}
          onCheck={tab.check}
          onContinue={onRestart}
          onRestored={() => void state.refreshProfile().catch(() => undefined)}
          onSignIn={onSignIn}
        />
      )}
    </ActingIn.Provider>
  );
}

function SignedOut({ onOpenPin }: { onOpenPin: () => void }) {
  return (
    <div className="console-signed-out">
      <h1>Administration console</h1>
      <p>Sign in to Pin to manage this workspace. You come back here afterwards.</p>
      <button className="primary" onClick={onOpenPin}>
        Sign in
      </button>
    </div>
  );
}

function useConsoleDocument() {
  useEffect(() => {
    document.documentElement.classList.add('console-window');
    document.title = 'Pin Administration';
    trackActivity();
  }, []);
}

// Pin's own sign-in, then back to this console page (App turns a #admin link into the console).
function signInAndReturn() {
  const page = window.location.hash.slice(1);
  window.location.assign(`${window.location.pathname}#admin${page ? `/${page}` : ''}`);
}

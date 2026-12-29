import { useCallback, useEffect, useRef, useState } from 'react';
import { interfaceSounds } from './sounds';
import { Login } from './Login';
import { PinApi, nativeAvailable, type Actor } from './api';
import { sessionEnded, useSession, type SignedIn } from './useSession';
import { useWorkspace } from './useWorkspace';
import { Icon } from './ui';
import { Chat } from './Chat';
import { Documents } from './Documents';
import { Applications } from './Applications';
import { Trail } from './Trail';
import { ReviewQueue } from './Review';
import { Sidebar } from './Sidebar';
import { openSearchHit, type SearchHit } from './search/GlobalSearch';
import { Toolbar, useShortcuts } from './Toolbar';
import type { Section } from './sectionTypes';
import type { RecentItem } from './useRecents';
import { Agents } from './agents/Agents';
import { useAgentsUi } from './agents/useAgentsUi';
import { Page, PageHeader } from './layout';
import type { AgentRunSummary } from './agents/types';
import type { Navigation } from './quick/handoff';
import { PrefillScope, usePrefillProvider } from './quick/prefill';
import { useDesktopBridge } from './quick/useDesktopBridge';
import { ConnectServer } from './server/ConnectServer';
import { hostOf, originOf, useServerConfig } from './server/serverConfig';
import { consolePageOf, consoleView } from './console/catalog';
import { openAdminConsole } from './console/openConsole';
import { ActingIn, useTabBinding } from './useTabBinding';
import { WorkspaceConflict } from './WorkspaceConflict';
import { useNativeDownloads } from './useNativeDownloads';

// Adding a section is one entry here. Give it `tab` to join the toolbar, a `mode` for its own Recent list and model choice.
const sections: Section[] = [
  {
    id: 'chat',
    label: 'Chat',
    subtitle: '',
    icon: 'chat',
    tab: true,
    mode: 'chat',
    newLabel: 'New chat',
    recent: { label: 'Recent chats', empty: 'Your chats will appear here.' },
    view: props => <Chat {...props} />,
  },
  {
    id: 'documents',
    label: 'Documents',
    subtitle: 'From sources to reviewed drafts',
    icon: 'documents',
    tab: true,
    mode: 'documents',
    newLabel: 'New session',
    recent: { label: 'Recent document sessions', empty: 'Your document sessions will appear here.' },
    view: props => <Documents {...props} />,
  },
  {
    id: 'apps',
    label: 'Apps',
    subtitle: 'Prepare actions with confidence',
    icon: 'apps',
    tab: true,
    mode: 'apps',
    newLabel: 'New app run',
    recent: { label: 'Recent app runs', empty: 'Your app runs will appear here.' },
    view: props => <Applications {...props} />,
  },
  {
    id: 'agents',
    label: 'Agents',
    subtitle: 'Approved assistants you run on demand',
    icon: 'agents',
    tab: true,
    newLabel: 'New agent',
    view: props => <Agents api={props.api} state={props.state} ui={props.agents} />,
  },
  {
    id: 'review',
    label: 'Review',
    subtitle: 'Independent decisions waiting for you',
    icon: 'check',
    visible: actor => actor?.role === 'admin' || !!actor?.scopes.includes('gates:decide'),
    view: props => <ReviewQueue {...props} />,
  },
  {
    id: 'trail',
    label: 'Trail & evidence',
    subtitle: 'The record behind your work',
    icon: 'trail',
    view: props => <Trail {...props} />,
  },
];
// Administrators and duty-role holders get the Administration console, which opens in its own window or tab.
const administers = (actor: Actor | undefined) => actor?.role === 'admin' || !!actor?.roles?.length;
export function App() {
  const [webBase, setWebBase] = useState(localStorage.getItem('pin-service') || '');
  const [nav, setNav] = useState<Navigation>();
  // The Mac app talks to the server native holds; a change signs this window out of the old one.
  const server = useServerConfig(config => {
    if (signedIn()) endSession(config.url ? `Now connected to ${hostOf(config.url)}. Sign in again.` : sessionEnded);
  });
  const base = nativeAvailable ? originOf(server?.url ?? '') : webBase;
  // The one place a session starts and ends: sign-in, sign-out, the inactivity lock and any 401 from the API.
  const { session, api, gate, login, switched, endSession, signOut, signedIn } = useSession(base);
  useDesktopBridge({ token: session?.token ?? '', base, onNavigate: setNav, onSignOut: () => void signOut() });
  function signIn(result: SignedIn, base: string) {
    if (!nativeAvailable) {
      localStorage.setItem('pin-service', base);
      setWebBase(base);
    }
    login(result);
  }
  if (nativeAvailable && !server) return null;
  if (nativeAvailable && server && !server.url) return <ConnectServer config={server} />;
  if (session === undefined) return null;
  return session ? (
    // Keyed by session: a workspace switch remounts everything, so nothing from the previous workspace survives.
    <Workspace
      key={session.key}
      api={api}
      logout={() => void signOut()}
      onSwitched={result => void switched(result)}
      onRestart={() => login({})}
      onSignIn={() => endSession('Sign in to continue in this tab.')}
      nav={nav}
      onNavHandled={() => setNav(undefined)}
    />
  ) : (
    <Login onLogin={signIn} gate={gate} server={server} />
  );
}

interface WorkspaceProps {
  api: PinApi;
  logout: () => void;
  onSwitched: (result: SignedIn) => void;
  /** Starts the view again on the shared session (another tab changed it and this one follows). */
  onRestart: () => void;
  onSignIn: () => void;
  nav?: Navigation;
  onNavHandled: () => void;
}
function Workspace({ api, logout, onSwitched, onRestart, onSignIn, nav, onNavHandled }: WorkspaceProps) {
  const state = useWorkspace(api);
  const tab = useTabBinding(api, state.profile);
  useNativeDownloads(state.setNotice, state.setError);
  const agents = useAgentsUi(api);
  // Email and notification links open a section by name, such as /#review.
  const linked = sections.find(section => section.id === window.location.hash.slice(1));
  useConsoleLink(administers(state.profile?.actor));
  const [pageId, setPageId] = useState((linked ?? sections[0]).id);
  const [listedId, setListedId] = useState(linked?.tab ? linked.id : sections[0].id);
  const actor = state.profile?.actor;
  const visible = sections.filter(section => section.visible?.(actor) ?? true);
  const tabs = visible.filter(section => section.tab);
  const records = visible.filter(section => !section.tab);
  const current = visible.find(section => section.id === pageId) ?? visible[0];
  // Opening Agents always shows fresh runs, even if an earlier fetch failed.
  useEffect(() => {
    if (current.id === 'agents') void agents.refreshRuns();
    // Leaving Chat ends a private chat.
    if (current.id !== 'chat') state.privateChat.leave();
  }, [current.id]);
  const listed = sections.find(section => section.id === listedId)!;
  // Tab sections stay mounted once visited, so switching keeps their drafts and scroll position.
  const seen = useRef(new Set<string>());
  seen.current.add(current.id);
  const mounted = visible.filter(section => section.id === current.id || (section.tab && seen.current.has(section.id)));

  const navigate = useCallback(
    (id: string) => {
      const consolePage = consolePageOf(id);
      if (consolePage !== undefined) return openAdminConsole(api, consolePage);
      if (id !== current.id) interfaceSounds.play('navigate');
      setPageId(id);
      if (sections.find(section => section.id === id)?.tab) setListedId(id);
    },
    [current.id],
  );
  // On Agents, New opens the proposal sheet instead of resetting a conversation.
  const startNew = useCallback(() => {
    if (listed.id === 'agents') agents.setSheet({ kind: 'new' });
    else state.reset();
    navigate(listed.id);
  }, [state.reset, navigate, listed.id, agents.setSheet]);
  useShortcuts(tabs, navigate, startNew);
  const prefill = usePrefillProvider(nav, {
    goTo: navigate,
    openConversation: id => void state.selectConversation(id),
    done: onNavHandled,
  });
  // Chats can be created elsewhere (the quick panel), so refresh the recents when the window returns or is handed work.
  const { refreshConversations } = state;
  useEffect(() => {
    const refresh = () => void refreshConversations().catch(() => undefined);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refreshConversations]);
  useEffect(() => {
    if (nav) void refreshConversations().catch(() => undefined);
  }, [nav, refreshConversations]);
  // An item opens in the section that owns it, whichever page you are on.
  async function open(item: RecentItem) {
    interfaceSounds.play('navigate');
    const owner = sections.find(section => section.mode === item.mode) ?? sections[0];
    setPageId(owner.id);
    setListedId(owner.id);
    await state.selectConversation(item.id);
  }

  function openAgentRun(run: AgentRunSummary) {
    interfaceSounds.play('navigate');
    navigate('agents');
    agents.openRun(run);
  }

  function openHit(hit: SearchHit) {
    void openSearchHit(hit, { navigate, selectConversation: state.selectConversation, openRun: state.refreshDetail });
  }

  return (
    <ActingIn.Provider value={tab.actingIn}>
      <div className={`workspace ${nativeAvailable ? 'desktop' : ''}`}>
        <Toolbar tabs={tabs} current={current} state={state} api={api} onNavigate={navigate} onOpenHit={openHit} />
        <div className="shell">
          <Sidebar
            records={records}
            page={current.id}
            listed={listed}
            state={state}
            onNavigate={navigate}
            onNew={startNew}
            onOpen={item => void open(item)}
            agents={agents}
            onOpenAgentRun={openAgentRun}
            api={api}
            logout={logout}
            onSwitched={onSwitched}
            onOpenConsole={administers(actor) ? () => openAdminConsole(api) : undefined}
          />
          <main className="main">
            {state.error && (
              <div className="error global-message" role="alert">
                {state.error}
                {state.offline && (
                  <button
                    className="text-button"
                    onClick={() => void state.action(() => state.refreshProfile(), 'Connection refreshed.')}
                  >
                    Reconnect
                  </button>
                )}
              </div>
            )}
            {state.notice && (
              <div className="notice global-message" role="status">
                <Icon name="check" size={16} />
                {state.notice}
              </div>
            )}
            {mounted.map(section => (
              <Page key={section.id} active={section.id === current.id} fill={section.id === 'chat'}>
                <PageHeader title={section.label} subtitle={section.subtitle} />
                <PrefillScope pending={section.id === current.id ? prefill : undefined}>
                  {section.view({ api, state, agents, navigate })}
                </PrefillScope>
              </Page>
            ))}
          </main>
        </div>
      </div>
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

// An emailed /#admin link: the browser tab becomes the console, since a pop-up opened on load would be blocked.
function useConsoleLink(allowed: boolean) {
  useEffect(() => {
    const page = consolePageOf(window.location.hash.slice(1));
    if (!allowed || page === undefined || nativeAvailable) return;
    window.location.replace(`${window.location.pathname}?view=${consoleView}${page ? `#${page}` : ''}`);
  }, [allowed]);
}

import { useEffect, useState } from 'react';
import type { PinApi } from '../api';
import { Icon } from '../ui';
import type { WorkspaceState } from '../useWorkspace';
import { ConsoleAccount } from './ConsoleAccount';
import { ConsoleSearch } from './ConsoleSearch';
import { groups, pagesFor, type ConsolePage } from './catalog';
import { useOverview } from './home/useOverview';
import { views } from './pages';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  onOpenPin: () => void;
  // The browser tab can end the session; the Mac window leaves that to Pin.
  onSignOut?: () => void;
}

// The Administration console: search on top, grouped pages on the left, one page of settings at a time.
export function AdminConsole({ api, state, onOpenPin, onSignOut }: Props) {
  const actor = state.profile?.actor;
  const available = pagesFor(actor);
  const [pageId, openPage] = useHashPage();
  const workspace = useWorkspaceName(api) ?? actor?.workspace;
  // Sidebar labels refresh when the window regains focus and when another page opens (after a save elsewhere).
  const { overview } = useOverview(api, pageId);
  if (!state.profile) return <div className="console-loading" role="status" aria-label="Loading" />;
  const page = available.find(p => p.id === pageId) ?? available[0];
  return (
    <div className="console">
      <header className="console-bar">
        <div className="console-brand">
          <picture>
            <source media="(prefers-color-scheme: dark)" srcSet="/identity/pin-logo-dark.svg" />
            <img src="/identity/pin-logo-light.svg" alt="Pin" />
          </picture>
          <span>Administration console</span>
        </div>
        <ConsoleSearch api={api} pages={available} onOpen={openPage} />
        <div className="console-who">
          <span title={actor?.name}>{workspace}</span>
          <button className="secondary" onClick={onOpenPin}>
            Open Pin
          </button>
          {onSignOut ? (
            <ConsoleAccount name={actor?.name} workspace={workspace} onSignOut={onSignOut} />
          ) : (
            <span className="console-name">{actor?.name}</span>
          )}
        </div>
      </header>
      <ConsoleNav pages={available} current={page?.id} status={overview?.status} onOpen={openPage} />
      <main className="console-main">
        <Messages state={state} />
        {page ? <ConsolePageView key={page.id} page={page} api={api} state={state} openPage={openPage} /> : <NoPages />}
      </main>
    </div>
  );
}

function ConsoleNav({
  pages,
  current,
  status,
  onOpen,
}: {
  pages: ConsolePage[];
  current?: string;
  status?: Record<string, string>;
  onOpen: (id: string) => void;
}) {
  // In a narrow window the navigation is one scrolling row; keep the open page in view.
  useEffect(() => {
    document
      .querySelector('.console-nav [aria-current=page]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <nav className="console-nav" aria-label="Settings">
      {groups.map(group => {
        const members = pages.filter(page => page.group === group.id);
        if (!members.length) return null;
        return (
          <div className="console-group" key={group.id}>
            <h2>
              <Icon name={group.icon} size={16} />
              <span>{group.id}</span>
            </h2>
            {members.map(page => (
              <a
                key={page.id}
                href={`#${page.id}`}
                aria-current={page.id === current ? 'page' : undefined}
                onClick={event => {
                  event.preventDefault();
                  onOpen(page.id);
                }}
              >
                <span className="console-link-label">{page.label}</span>
                {status?.[page.id] && (
                  <span className="console-status" data-tone={tone(status[page.id])}>
                    {status[page.id]}
                  </span>
                )}
              </a>
            ))}
          </div>
        );
      })}
    </nav>
  );
}

// Labels that ask for something stand out; the rest stay quiet.
const tone = (label: string) =>
  /waiting|near limit|overdue|uncertain|expiring|not set up/i.test(label) ? 'attention' : 'calm';

function ConsolePageView({
  page,
  api,
  state,
  openPage,
}: {
  page: ConsolePage;
  api: PinApi;
  state: WorkspaceState;
  openPage: (id: string) => void;
}) {
  useEffect(() => {
    document.title = `${page.label} · Pin Administration`;
  }, [page.label]);
  return (
    <article className={`console-page ${page.repeatsTitle ? 'repeats-title' : ''}`}>
      <header className="console-page-header">
        <span className="eyebrow">{page.group}</span>
        <h1>{page.label}</h1>
        <p>{page.summary}</p>
      </header>
      {views[page.id]?.({ api, state, openPage })}
    </article>
  );
}

function Messages({ state }: { state: WorkspaceState }) {
  return (
    <>
      {state.error && (
        <div className="error global-message" role="alert">
          {state.error}
        </div>
      )}
      {state.notice && (
        <div className="notice global-message" role="status">
          <Icon name="check" size={16} />
          {state.notice}
        </div>
      )}
    </>
  );
}

function NoPages() {
  return (
    <article className="console-page">
      <header className="console-page-header">
        <h1>Nothing to administer</h1>
        <p>Your account has no administrator or duty role in this workspace.</p>
      </header>
    </article>
  );
}

/** The open page lives in the address (#people), so a link, reload or the back button keeps it. A page may own what follows a slash (#people/ada). */
function useHashPage(): [string, (id: string) => void] {
  const raw = () => decodeURIComponent(window.location.hash.slice(1));
  const read = () => raw().split('/')[0];
  const [page, setPage] = useState(read);
  useEffect(() => {
    const follow = () => setPage(read());
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const open = (id: string) => {
    if (id !== raw()) window.location.hash = id;
    setPage(id.split('/')[0]);
    document.querySelector('.console-main')?.scrollTo({ top: 0 });
  };
  return [page, open];
}

function useWorkspaceName(api: PinApi): string | undefined {
  const [name, setName] = useState<string>();
  useEffect(() => {
    api.get<{ workspaces: { name: string; current: boolean }[] }>('/me/workspaces').then(
      result => setName(result.workspaces.find(w => w.current)?.name),
      () => undefined,
    );
  }, [api]);
  return name;
}

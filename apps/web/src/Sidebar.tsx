import { useEffect, useId, useState } from 'react';
import { nativeAvailable, type PinApi } from './api';
import { AccountMenu } from './AccountMenu';
import { NotificationBell } from './NotificationBell';
import { RecentList } from './RecentList';
import type { Section } from './sectionTypes';
import type { WorkspaceState } from './useWorkspace';
import { isAgentRun, type RecentItem } from './useRecents';
import { Icon } from './ui';
import { AgentRunList } from './agents/AgentRunList';
import type { AgentsUi } from './agents/useAgentsUi';
import type { AgentRunSummary } from './agents/types';
import { useMemberships } from './useMemberships';
import type { SignedIn } from './useSession';

interface SidebarProps {
  // Sections shown at the foot (Review, Trail), already filtered by role.
  records: Section[];
  page: string;
  // The tab section this sidebar is scoped to; stays put while on a records page.
  listed: Section;
  state: WorkspaceState;
  onNavigate: (id: string) => void;
  onNew: () => void;
  onOpen: (item: RecentItem) => void;
  agents: AgentsUi;
  onOpenAgentRun: (run: AgentRunSummary) => void;
  api: PinApi;
  logout: () => void;
  // Receives the session a workspace switch returns.
  onSwitched: (result: SignedIn) => void;
  // Set for people who may open the Administration console.
  onOpenConsole?: () => void;
}

export function Sidebar({
  records,
  page,
  listed,
  state,
  onNavigate,
  onNew,
  onOpen,
  agents,
  onOpenAgentRun,
  api,
  logout,
  onSwitched,
  onOpenConsole,
}: SidebarProps) {
  const actor = state.profile?.actor;
  const memberships = useMemberships(api, onSwitched, state.setError);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyId = useId();
  useEffect(() => setHistoryOpen(false), [page, listed.id]);
  return (
    <aside className="sidebar">
      <div className="sidebar-header">{memberships.current?.name ?? actor?.workspace ?? 'Connecting…'}</div>
      <button
        className="new-work"
        onClick={() => {
          setHistoryOpen(false);
          onNew();
        }}
      >
        <Icon name="plus" size={16} />
        {listed.newLabel}
        {nativeAvailable && <kbd>⌘N</kbd>}
      </button>
      <button
        className="history-toggle secondary"
        onClick={() => setHistoryOpen(open => !open)}
        aria-expanded={historyOpen}
        aria-controls={historyId}
        aria-label={`${listed.label} history`}
      >
        History
      </button>
      <div id={historyId} className="sidebar-history" data-open={historyOpen}>
        {listed.recent && listed.mode ? (
          <RecentList
            items={state.recents.filter(item => item.mode === listed.mode && !isAgentRun(item))}
            copy={listed.recent}
            selectedId={state.conversationId}
            onOpen={item => {
              setHistoryOpen(false);
              onOpen(item);
            }}
          />
        ) : (
          <AgentRunList
            runs={agents.runs}
            selectedRunId={agents.focus?.runId}
            onOpen={run => {
              setHistoryOpen(false);
              onOpenAgentRun(run);
            }}
          />
        )}
      </div>
      <div className="sidebar-foot">
        <nav className="records" aria-label="Records">
          {records.map(section => (
            <button
              key={section.id}
              className={page === section.id ? 'active' : ''}
              aria-current={page === section.id ? 'page' : undefined}
              title={section.label}
              onClick={() => onNavigate(section.id)}
            >
              <Icon name={section.icon} size={16} />
              {section.label}
            </button>
          ))}
          {onOpenConsole && (
            <button className="console-link" title="Administration console" onClick={onOpenConsole}>
              <Icon name="admin" size={16} />
              Administration console
              <Icon name="external" size={13} />
            </button>
          )}
        </nav>
        <AccountMenu
          api={api}
          actor={actor}
          logout={logout}
          memberships={memberships}
          trailing={<NotificationBell api={api} onNavigate={onNavigate} />}
        />
      </div>
    </aside>
  );
}

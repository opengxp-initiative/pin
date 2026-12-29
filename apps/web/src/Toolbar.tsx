import { useEffect, type CSSProperties } from 'react';
import { nativeAvailable } from './api';
import type { Section } from './sectionTypes';
import type { WorkspaceState } from './useWorkspace';
import { modalOpen } from './modal';
import { Icon } from './ui';
import type { PinApi } from './api';
import { GlobalSearch, type SearchHit } from './search/GlobalSearch';

interface ToolbarProps {
  tabs: Section[];
  current: Section;
  state: WorkspaceState;
  api: PinApi;
  onNavigate: (id: string) => void;
  onOpenHit: (hit: SearchHit) => void;
}

// One row for web and Mac. `data-tauri-drag-region` sits only on empty containers: Tauri
// matches the event target itself, so buttons and selects stay clickable inside them.
export function Toolbar({ tabs, current, state, api, onNavigate, onOpenHit }: ToolbarProps) {
  const index = tabs.findIndex(tab => tab.id === current.id);
  const pending = state.detail?.proposals.some(proposal => proposal.status === 'pending');
  return (
    <header className="toolbar" data-tauri-drag-region>
      <div className="toolbar-lead" data-tauri-drag-region>
        <picture>
          <source media="(prefers-color-scheme: dark)" srcSet="/identity/pin-logo-dark.svg" />
          <img className="brand-logo" src="/identity/pin-logo-light.svg" alt="Pin" />
        </picture>
      </div>
      <div className="toolbar-gap" data-tauri-drag-region />
      <nav
        className="segmented"
        aria-label="Work mode"
        data-selected={index >= 0}
        style={{ '--index': Math.max(index, 0), '--count': tabs.length } as CSSProperties}
      >
        <span className="segmented-thumb" aria-hidden="true" />
        {tabs.map((tab, position) => (
          <button
            key={tab.id}
            aria-current={current.id === tab.id ? 'page' : undefined}
            onClick={() => onNavigate(tab.id)}
            title={nativeAvailable ? `${tab.label} (⌘${position + 1})` : tab.label}
          >
            <Icon name={tab.icon} size={16} />
            {tab.label}
            {tab.id === 'documents' && pending && <span className="nav-dot" aria-label="Review pending" />}
          </button>
        ))}
      </nav>
      <div className="toolbar-gap" data-tauri-drag-region />
      <div className="toolbar-search">
        <GlobalSearch api={api} state={state} onOpen={onOpenHit} />
      </div>
    </header>
  );
}

// Native only; browsers keep their own shortcuts. ⌘1..n switch tabs, ⌘N starts a new item.
export function useShortcuts(tabs: Section[], onNavigate: (id: string) => void, onNew: () => void) {
  useEffect(() => {
    if (!nativeAvailable) return;
    function onKey(event: KeyboardEvent) {
      if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || modalOpen()) return;
      const tab = tabs[Number(event.key) - 1];
      if (tab) {
        event.preventDefault();
        onNavigate(tab.id);
      } else if (event.key.toLowerCase() === 'n') {
        event.preventDefault();
        onNew();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tabs, onNavigate, onNew]);
}

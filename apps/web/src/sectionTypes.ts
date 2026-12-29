import type { ReactNode } from 'react';
import type { Actor, PinApi } from './api';
import type { Mode } from '@pin/core';
import type { RecentCopy } from './RecentList';
import type { WorkspaceState } from './useWorkspace';
import type { AgentsUi } from './agents/useAgentsUi';

export interface ViewProps {
  api: PinApi;
  state: WorkspaceState;
  // Agents state shared with the sidebar and the New shortcut; only the Agents section reads it.
  agents: AgentsUi;
  /** Opens another section, such as Trail & evidence for the selected run. */
  navigate: (id: string) => void;
}

// One entry per section. `tab` sections sit in the toolbar (⌘1..n in order); the rest live at the sidebar foot.
// A section with a `mode` gets its own Recent list and model choice.
export interface Section {
  id: string;
  label: string;
  subtitle: string;
  icon: string;
  tab?: boolean;
  mode?: Mode;
  newLabel?: string;
  recent?: RecentCopy;
  visible?: (actor: Actor | undefined) => boolean;
  view: (props: ViewProps) => ReactNode;
}

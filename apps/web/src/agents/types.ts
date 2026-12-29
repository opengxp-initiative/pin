import type { PinApi, RunDetail } from '../api';
import type { WorkspaceState } from '../useWorkspace';

export interface AgentEntry {
  id: string;
  revisionId: string;
  version: number;
  status: string;
  current: boolean;
  name: string;
  description: string;
  instructions?: string;
  instructionsDigest: string;
  model: string | null;
  mode: 'chat' | 'documents';
  tools: string[];
  memory: 'none' | 'conversation';
  maxOutputTokens?: number | null;
  proposedBy: string;
  decidedBy?: string;
  decisionReason?: string;
}

export type AgentRun = RunDetail['run'] & { agent?: { id: string; version: number } };

/** One row of GET /agents/runs: the caller's own run with its agent as it was at that version. */
export interface AgentRunSummary {
  id: string;
  agentId: string;
  agentName: string;
  agentVersion: number;
  input: string;
  status: string;
  createdAt: string;
  conversationId: string;
}

export interface AgentProps {
  api: PinApi;
  state: WorkspaceState;
  refresh: () => Promise<void>;
}

export const toolLabels: Record<string, string> = { 'documents.read': 'Search retained sources' };

export const memoryLabel = (memory: AgentEntry['memory']) =>
  memory === 'conversation' ? 'Remembers the conversation' : 'No memory between runs';

export function canDecide(state: WorkspaceState, entry: AgentEntry) {
  const actor = state.profile?.actor;
  if (!actor || !(actor.role === 'admin' || actor.scopes.includes('gates:decide'))) return false;
  return entry.status === 'proposed' ? actor.id !== entry.proposedBy : entry.current && entry.status === 'approved';
}

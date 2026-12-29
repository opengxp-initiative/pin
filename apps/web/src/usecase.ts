import type { WorkspaceState } from './useWorkspace';

export interface Usecase {
  id: string;
  name: string;
  version: number;
  classification: string;
  rationale: string;
  status: string;
  reviewers: string[];
  retentionDays?: number;
  annex22?: Record<string, any>;
  proposedBy: string;
  decidedBy?: string;
  decisionReason?: string;
}

export function canDecide(state: WorkspaceState, usecase: Usecase) {
  const actor = state.profile?.actor;
  if (!actor || actor.id === usecase.proposedBy || usecase.status !== 'proposed') return false;
  return actor.role === 'admin' || actor.scopes.includes('gates:decide');
}

export function splitIds(value: string) {
  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

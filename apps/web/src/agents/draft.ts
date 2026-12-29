// Pure helpers for the New agent sheet and My drafts. No DOM imports, so the node tests can load this file.
import type { FreshProof } from '@pin/core';

export type AgentMode = 'chat' | 'documents';
export type Memory = 'none' | 'conversation';

// Mirrors the server's storage ceiling; the route's instruction token limit is checked when proposing.
export const INSTRUCTIONS_MAX = 64000;
const INSTRUCTIONS_MIN = 10;
/** Mirrors the server's bounds for an agent's output cap; a route's approved cap is the lower ceiling when one is named. */
export const OUTPUT_CAP_MIN = 16;
export const OUTPUT_CAP_MAX = 400_000;

/** Mirrors the server's modeTools; the server stays the authority and re-checks every proposal. */
export const modeTools: Record<AgentMode, string[]> = { chat: [], documents: ['documents.read'] };

export interface Draft {
  name: string;
  description: string;
  instructions: string;
  mode: AgentMode;
  tools: string[];
  /** Registry route key, or '' for Auto. */
  model: string;
  memory: Memory;
  /** Output cap in tokens as typed; empty means the route's own approved cap. */
  maxOutputTokens: string;
  reason: string;
  password: string;
  /** An OIDC step-up confirmation, for people who sign in with their organization account. */
  proof?: FreshProof;
}

export const blankDraft: Draft = {
  name: '',
  description: '',
  instructions: '',
  mode: 'chat',
  tools: [],
  model: '',
  memory: 'none',
  maxOutputTokens: '',
  reason: '',
  password: '',
};

/** Tools the proposer may pick: the mode's tools that the workspace policy currently allows. */
export const allowedTools = (mode: AgentMode, policyTools: string[]) =>
  modeTools[mode].filter(tool => policyTools.includes(tool));

export type DraftField = 'name' | 'description' | 'instructions' | 'maxOutputTokens' | 'reason' | 'password';

/** The approved output cap of the chosen route, when the sign-in profile names it. Auto has no single route. */
export const routeCap = (routes: { route: string; maxOutputTokens?: number }[] | undefined, model: string) =>
  model ? routes?.find(item => item.route === model)?.maxOutputTokens : undefined;

/** The most this agent may ask for: the chosen route's approved cap, never more than the global bound. */
export const outputCapMax = (cap?: number) => Math.min(cap ?? OUTPUT_CAP_MAX, OUTPUT_CAP_MAX);

function outputCapProblem(text: string, cap?: number) {
  if (!text.trim()) return undefined;
  const value = Number(text);
  const max = outputCapMax(cap);
  if (!Number.isInteger(value) || value < OUTPUT_CAP_MIN || value > max)
    return `Use a whole number of tokens from ${OUTPUT_CAP_MIN} to ${max}${cap ? ", the route's approved cap" : ''}, or leave it empty.`;
  return undefined;
}

/** First problem per field, in the server's own limits. Empty means the sheet may submit. */
export function validateDraft(draft: Draft, routeOutputCap?: number): Partial<Record<DraftField, string>> {
  const problems: Partial<Record<DraftField, string>> = {};
  const name = draft.name.trim();
  const description = draft.description.trim();
  const instructions = draft.instructions.trim();
  if (name.length < 3) problems.name = 'Give the agent a name of at least 3 characters.';
  else if (name.length > 100) problems.name = 'Keep the name under 100 characters.';
  if (description.length < 3) problems.description = 'Say in a sentence what this agent is for.';
  else if (description.length > 500) problems.description = 'Keep the description under 500 characters.';
  if (instructions.length < INSTRUCTIONS_MIN) problems.instructions = 'Instructions need at least 10 characters.';
  else if (instructions.length > INSTRUCTIONS_MAX)
    problems.instructions = `Instructions are limited to ${INSTRUCTIONS_MAX} characters.`;
  const capProblem = outputCapProblem(draft.maxOutputTokens, routeOutputCap);
  if (capProblem) problems.maxOutputTokens = capProblem;
  if (draft.reason.trim().length < 3) problems.reason = 'Tell the reviewer why this agent is needed.';
  if (!draft.password && !draft.proof) problems.password = 'Confirm it is you.';
  return problems;
}

export const canSubmit = (draft: Draft, routeOutputCap?: number) =>
  Object.keys(validateDraft(draft, routeOutputCap)).length === 0;

/** Request body for propose and revise. Tools outside the mode's allowed set are dropped, never sent. */
export function draftPayload(draft: Draft, policyTools: string[]) {
  const allowed = allowedTools(draft.mode, policyTools);
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    instructions: draft.instructions.trim(),
    mode: draft.mode,
    tools: draft.tools.filter(tool => allowed.includes(tool)),
    model: draft.model || null,
    memory: draft.memory,
    // null clears a cap on revision and means "the route's cap" on a new agent.
    maxOutputTokens: draft.maxOutputTokens.trim() ? Number(draft.maxOutputTokens) : null,
    reason: draft.reason.trim(),
    ...(draft.proof ? { proof: draft.proof } : { password: draft.password }),
  };
}

/** Prefills the sheet from an existing version; the reason and password are always asked again. */
export function draftFromEntry(entry: {
  name: string;
  description: string;
  instructions?: string;
  mode: AgentMode;
  tools: string[];
  model: string | null;
  memory: Memory;
  /** A stored number, or the text of a draft being reopened. */
  maxOutputTokens?: number | string | null;
}): Draft {
  return {
    ...blankDraft,
    name: entry.name,
    description: entry.description,
    instructions: entry.instructions ?? '',
    mode: entry.mode,
    tools: entry.tools,
    model: entry.model ?? '',
    memory: entry.memory,
    maxOutputTokens: entry.maxOutputTokens == null ? '' : String(entry.maxOutputTokens),
  };
}

export interface DraftStatus {
  key: 'waiting' | 'changes' | 'approved' | 'withdrawn' | 'retired';
  label: string;
}

const statusOf: Record<string, DraftStatus> = {
  proposed: { key: 'waiting', label: 'Waiting for approval' },
  rejected: { key: 'changes', label: 'Changes requested' },
  approved: { key: 'approved', label: 'Approved' },
  withdrawn: { key: 'withdrawn', label: 'Withdrawn' },
  retired: { key: 'retired', label: 'Retired' },
};

/** Server status to the proposer's wording. Superseded versions are not drafts anymore and map to undefined. */
export const draftStatus = (status: string): DraftStatus | undefined => statusOf[status];

interface DraftEntry {
  id: string;
  version: number;
  status: string;
  proposedBy: string;
}

/** The proposer's newest version of each agent they proposed, excluding versions replaced by a revision. */
export function myDrafts<T extends DraftEntry>(entries: T[], actorId: string | undefined): T[] {
  const newest = new Map<string, T>();
  for (const entry of entries) {
    if (entry.proposedBy !== actorId) continue;
    const seen = newest.get(entry.id);
    if (!seen || entry.version > seen.version) newest.set(entry.id, entry);
  }
  return [...newest.values()].filter(entry => draftStatus(entry.status));
}

/** Revise is for open or sent-back drafts; withdraw only while the proposal waits. */
export const canRevise = (status: string) => status === 'proposed' || status === 'rejected';
export const canWithdraw = (status: string) => status === 'proposed';

export const mayPropose = (actor?: { scopes: string[] }) => !!actor?.scopes.includes('agents:propose');

export const firstLine = (text: string | undefined) => (text ?? '').trim().split('\n')[0];

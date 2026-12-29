import { z } from 'zod';
import { digest, type RecordData } from './store.ts';
import { routeKey } from './registry-model.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import { limitBounds } from '@pin/runtime-pi';

/** Policy tools an agent may hold per mode. Chat has no tools; documents may search retained sources. */
export const modeTools: Record<'chat' | 'documents', string[]> = {
  chat: [],
  documents: ['documents.read'],
};

/** Broker tool name granted by each policy tool. */
export const brokerToolFor: Record<string, string> = { 'documents.read': 'source_search' };

export const agentInstructionsMaxChars = 64000;

export const approval = { reason: z.string().min(3).max(2000), ...proofFields };

export const contentSchema = z
  .object({
    name: z.string().trim().min(3).max(100),
    description: z.string().trim().min(3).max(500),
    // Storage ceiling only; the route's approved maxInstructionTokens is the limit enforced at run creation.
    instructions: z.string().trim().min(10).max(agentInstructionsMaxChars),
    model: routeKey.nullable().default(null),
    mode: z.enum(['chat', 'documents']),
    tools: z.array(z.string().min(1).max(60)).max(10).default([]),
    memory: z.enum(['none', 'conversation']).default('none'),
    /** Lower output cap for this agent's runs; it never raises the route's approved cap. */
    maxOutputTokens: z.number().int().min(16).max(limitBounds.maxOutputTokens.max).nullish(),
  })
  .strict();
export type AgentContent = z.infer<typeof contentSchema>;

export const proposeBody = contentSchema.extend(approval).strict();
export const reviseBody = contentSchema.partial().extend(approval).strict();
export const decisionBody = z
  .object({
    decision: z.enum(['approve', 'reject', 'retire', 'withdraw']),
    expectedVersion: z.number().int().min(1),
    ...approval,
  })
  .strict();

export const revisionId = (agentId: string, version: number) => `agent:${agentId}:v${version}`;

/** Tools must be a subset of the mode's policy tools; the stored list is sorted and de-duplicated. */
export function normalizeContent(content: AgentContent): AgentContent {
  const allowed = modeTools[content.mode];
  const tools = [...new Set(content.tools)].sort();
  const unknown = tools.filter(tool => !allowed.includes(tool));
  if (unknown.length)
    throw Object.assign(new Error(`Tools not available in ${content.mode} mode: ${unknown.join(', ')}`), {
      statusCode: 400,
    });
  return { ...content, tools };
}

export function pickContent(revision: RecordData): AgentContent {
  const { name, description, instructions, model, mode, tools, memory, maxOutputTokens } = revision;
  return { name, description, instructions, model, mode, tools, memory, maxOutputTokens };
}

export function makeRevision(
  actor: RecordData,
  agentId: string,
  version: number,
  content: AgentContent,
  reason: string,
) {
  return {
    id: revisionId(agentId, version),
    agentId,
    version,
    workspace: actor.workspace,
    ...content,
    instructionsDigest: digest(content.instructions),
    reason,
    proposedBy: actor.id,
    createdAt: new Date().toISOString(),
  };
}

export function newHead(revision: RecordData, state: RecordData) {
  return {
    id: revision.agentId,
    workspace: revision.workspace,
    latestVersion: revision.version,
    approvedVersion: state.status === 'approved' ? revision.version : null,
    versions: { [revision.version]: state },
  };
}

/** Members never receive the system prompt text, only its digest; admins see the full revision. */
export function view(head: RecordData, revision: RecordData, includeInstructions: boolean) {
  const { id, instructions, ...content } = revision;
  return {
    ...content,
    ...(includeInstructions && { instructions }),
    id: head.id,
    revisionId: id,
    ...head.versions[revision.version],
    current: head.approvedVersion === revision.version,
  };
}

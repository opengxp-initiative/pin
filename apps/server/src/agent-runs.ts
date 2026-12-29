import { recentRuns } from './run-queries.ts';
import { z } from 'zod';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Context } from './context.ts';
import type { RunLifecycle } from './run-lifecycle.ts';
import { RunCreation, runInputMaxChars } from './run-create.ts';
import { Agents, approvedAgent } from './agents.ts';
import { brokerToolFor, revisionId } from './agent-model.ts';
import { digest, requireValue, type Actor } from './store.ts';

export type AgentBinding = {
  id: string;
  version: number;
  instructionsDigest: string;
  instructions: string;
  tools: string[];
  memory: 'none' | 'conversation';
  /** Agent output cap; it only lowers the route's cap. */
  maxOutputTokens: number | null;
};

const runBody = z
  .object({
    input: z.string().min(1).max(runInputMaxChars),
    conversationId: z.string().min(1).max(200).optional(),
    usecaseId: z.string().min(1).max(200).optional(),
  })
  .strict();

export function agentRoutes(c: Context, runs: RunLifecycle) {
  new Agents(c).routes();
  c.app.post('/api/v1/agents/:id/runs', async req => {
    const actor = await c.auth.actor(req, 'runs:write');
    return startAgentRun(c, runs, actor, c.params(req).id, c.body(req));
  });
  c.app.get('/api/v1/agents/runs', async req => {
    const actor = await c.auth.actor(req, 'runs:read');
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query ?? {});
    return ownRuns(c, actor, limit);
  });
  c.app.get('/api/v1/agents/:id/runs', async req => {
    const actor = await c.auth.actor(req, 'runs:read');
    const agentId = c.params(req).id;
    return recentRuns(c.store, actor, 20, { id: agentId });
  });
}

/** Starts a run on an approved agent through normal admission: policy, budget, privacy screening and the Trail. */
export async function startAgentRun(c: Context, runs: RunLifecycle, actor: Actor, agentId: string, raw: unknown) {
  const body = runBody.parse(raw);
  const agent = await approvedAgent(c, actor, agentId);
  requireValue(agent.memory === 'conversation' || !body.conversationId, 'This agent keeps no conversation memory');
  const run = await new RunCreation(c).create(actor, await runInput(c, actor, agent, body), binding(agent));
  runs.start(run, actor, 'agent-run');
  return run;
}

/** The caller's own agent runs across all agents, newest first, with the agent name as it was at that version. */
async function ownRuns(c: Context, actor: Actor, limit: number) {
  const runs = await recentRuns(c.store, actor, limit, 'all');
  return Promise.all(
    runs.map(async run => {
      const revision = await c.store.get('agent-revision', revisionId(run.agent.id, run.agent.version), actor);
      return {
        id: run.id,
        agentId: run.agent.id,
        agentName: revision?.name ?? 'Agent',
        agentVersion: run.agent.version,
        input: run.input,
        status: run.status,
        createdAt: run.createdAt,
        conversationId: run.conversationId,
      };
    }),
  );
}

export function binding(agent: Record<string, any>): AgentBinding {
  return {
    id: agent.agentId,
    version: agent.version,
    instructionsDigest: agent.instructionsDigest,
    instructions: agent.instructions,
    tools: agent.tools,
    memory: agent.memory,
    maxOutputTokens: agent.maxOutputTokens ?? null,
  };
}

async function runInput(_c: Context, _actor: Actor, agent: Record<string, any>, body: z.infer<typeof runBody>) {
  // Without its own route the agent uses workspace default routing at run creation (private before hosted).
  return { ...body, mode: agent.mode, ...(agent.model && { model: agent.model }), preset: 'agent' };
}

/** Agent tools are the intersection of its approved tools and the policy tools in force right now. */
export function agentTools(run: Record<string, any>, tools: ToolDefinition[], policyTools: string[]) {
  if (!run.agent) return tools;
  const granted = new Set(
    (run.agent.tools as string[]).filter(tool => policyTools.includes(tool)).map(tool => brokerToolFor[tool]),
  );
  return tools.filter(tool => granted.has(tool.name));
}

/**
 * Dispatch-time check: a retired or superseded agent version never starts or continues a run.
 * Returns the approved instructions, verified against the digest frozen in the run.
 */
export async function agentInstructions(c: Context, actor: Actor, run: Record<string, any>) {
  if (!run.agent) return undefined;
  const head = await c.store.get('agent', run.agent.id, actor);
  requireValue(head?.approvedVersion != null, 'Agent has been retired or is no longer approved', 403);
  requireValue(head!.approvedVersion === run.agent.version, 'Agent version changed; create a new run', 409);
  const revision = await c.store.get('agent-revision', revisionId(run.agent.id, run.agent.version), actor);
  requireValue(
    revision && digest(revision.instructions) === run.agent.instructionsDigest,
    'Agent record mismatch',
    409,
  );
  return revision!.instructions as string;
}

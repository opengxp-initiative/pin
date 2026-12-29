import { z } from 'zod';
import {
  limitBounds,
  requireContextFits,
  requireInstructionsFit,
  runLimits,
  systemPrompt,
  type RunLimits,
} from '@pin/runtime-pi';
import type { ResolvedModelRoute } from '@pin/core';
import { Context } from './context.ts';
import { id, digest, requireValue, type Actor, type Db } from './store.ts';
import { decideRoute } from './model-routing.ts';
import { routeKey } from './registry-model.ts';
import { controlledBinding, defaultUsecaseId } from './usecases.ts';
import type { AgentBinding } from './agent-runs.ts';
import { PrivacyEnforcement, type PrivacyOutcome } from './privacy-enforce.ts';
import {
  engineVersion,
  replayClasses,
  runtimeParameters,
  schemaVersion,
  softwareVersion,
  toolsFor,
} from './qualification-config.ts';
import { brokerToolFor } from './agent-model.ts';
import { ChangeControl } from './change-control.ts';
import { admissionPricing, chargesBudget } from './registry-model.ts';
import { PRIVATE_CHAT_TITLE, PrivateChats } from './private-chat.ts';
import { jsonDigest } from './manifest-digest.ts';
import { conversationOpen } from './run-queries.ts';

/** Long pasted documents are allowed; the route's input limit is the real bound and refuses explicitly. */
export const runInputMaxChars = 200000;

const createBody = z.object({
  conversationId: z.string().min(1).optional(),
  mode: z.enum(['chat', 'documents', 'apps']),
  model: routeKey.optional(),
  preset: z.enum(['general', 'completeness', 'application', 'agent']),
  usecaseId: z.string().min(1).max(200).optional(),
  input: z.string().min(1).max(runInputMaxChars),
  /** Optional lower output cap for this run; it can never raise the route or agent cap. */
  maxOutputTokens: z.number().int().min(1).max(limitBounds.maxOutputTokens.max).optional(),
  /** A private chat: company-private models only, not listed or kept, erased when it ends. */
  private: z.boolean().optional(),
  screeningVersion: z.number().int().nonnegative().optional(),
});
type CreateBody = z.infer<typeof createBody>;
type Binding = Awaited<ReturnType<typeof controlledBinding>> | undefined;

// Validates a run request, freezes its configuration and records it with its Trail event.
export class RunCreation {
  private privacy: PrivacyEnforcement;
  private privateChats: PrivateChats;

  constructor(private c: Context) {
    this.privacy = new PrivacyEnforcement(c);
    this.privateChats = new PrivateChats(c);
  }

  async create(a: Actor, raw: unknown, agent?: AgentBinding) {
    const { screeningVersion, ...b } = createBody.parse(raw);
    requireValue((b.preset === 'agent') === Boolean(agent), 'The agent preset requires an approved agent');
    requireValue(b.mode !== 'chat' || b.usecaseId === undefined, 'Chat runs cannot carry a use case');
    const binding = b.mode === 'chat' ? undefined : await controlledBinding(this.c, a, b.usecaseId ?? defaultUsecaseId);
    const run: Record<string, any> = await this.build(a, b, binding, agent);
    await new ChangeControl(this.c).requireQualifiedRun(a, run);
    // Screening precedes everything that stores or dispatches the text; a block leaves no run behind.
    const screened = await this.privacy.enforce(a, b.input, {
      profile: run.profile,
      route: run.modelConfig,
      entry: 'run',
      chat: b.mode === 'chat',
      screeningVersion,
      private: b.private,
    });
    if (screened.outcome.decision !== 'allow') run.privacy = screened.outcome;
    if (screened.outcome.masked) {
      b.input = screened.text;
      run.input = screened.text;
    }
    await this.persist(a, b, run, binding, screened.outcome);
    return run;
  }

  private async build(a: Actor, b: CreateBody, binding: Binding, agent?: AgentBinding) {
    const c = this.c;
    const config = await c.auth.policy(a);
    const routing = b.private
      ? await this.privateChats.admit(a, b, config, Boolean(agent))
      : await decideRoute(c.store, a, config, b.mode, b.model, c.config.testProvider);
    const run = {
      ...b,
      model: routing.route,
      routing,
      id: id(),
      actorId: a.id,
      workspace: a.workspace,
      conversationId: b.conversationId ?? id(),
      status: b.mode === 'chat' ? 'queued' : 'completed',
      // This instance executes the run it queues; recovery elsewhere waits until this lease has run out.
      ...(b.mode === 'chat' && { heldBy: c.instance.id }),
      reviewers: binding?.reviewers ?? [],
      output: '',
      createdAt: new Date().toISOString(),
      config,
    };
    await c.auth.model(a, run);
    if (binding)
      Object.assign(run, {
        usecaseId: binding.usecase.id,
        usecaseVersion: binding.usecase.version,
        profile: 'controlled',
        retention: 'controlled-retained',
      });
    else Object.assign(run, { profile: 'ordinary', retention: 'private-casual' });
    const route = await c.auth.route(run.model, a);
    if (chargesBudget(route)) await c.budget.precheck(a, admissionPricing(route).credentialRef);
    if (agent) Object.assign(run, { agent: frozenAgent(agent) });
    const limits = runLimits(route, agent?.maxOutputTokens, b.maxOutputTokens);
    // Explicit refusal before anything is stored or dispatched; nothing is silently cut.
    requireInstructionsFit(systemPrompt(run.preset, agent?.instructions, limits.maxOutputTokens), limits);
    requireContextFits(b.input, limits, 'Run input');
    const manifest = this.manifest(run, route, limits, binding, agent);
    Object.assign(run, {
      modelConfig: route,
      configManifest: manifest,
      configHash: jsonDigest(manifest),
      toolReplay: replayClasses(agent ? agent.tools.map(tool => brokerToolFor[tool] ?? tool) : toolsFor(run.mode)),
    });
    return run;
  }

  private manifest(run: any, route: ResolvedModelRoute, limits: RunLimits, binding: Binding, agent?: AgentBinding) {
    return {
      policy: run.config,
      modelRevision: { route: route.route, revisionId: route.revisionId, version: route.version },
      // How the route was chosen stays on the run and in the Trail, not in the hash:
      // the same effective model must keep conversation history regardless of selection path.
      route,
      preset: run.preset,
      prompt: promptRecord(run.preset, limits.maxOutputTokens, agent),
      ...(agent && { agent: { id: agent.id, version: agent.version, instructionsDigest: agent.instructionsDigest } }),
      mode: run.mode,
      ...(binding && {
        usecase: {
          id: binding.usecase.id,
          version: binding.usecase.version,
          classification: binding.usecase.classification,
        },
      }),
      engine: engineVersion(this.c.config.runtimeEngine),
      software: softwareVersion,
      schemas: schemaVersion,
      parameters: runtimeParameters(limits),
      tools: agent ? agent.tools : toolsFor(run.mode),
    };
  }

  private async ensureConversation(a: Actor, b: CreateBody, run: any, tx: Db) {
    const c = this.c;
    if (b.conversationId) {
      const conversation = await c.store.get('conversation', b.conversationId, a, tx);
      requireValue(
        conversation && conversation.actorId === a.id && conversation.workspace === a.workspace,
        'Conversation access denied',
        403,
      );
      requireValue(
        Boolean(conversation.private) === Boolean(b.private),
        'A private chat and an ordinary conversation cannot share runs',
        409,
      );
    } else
      await c.store.put(
        'conversation',
        {
          id: run.conversationId,
          actorId: a.id,
          workspace: a.workspace,
          // A private chat's title never derives from its content.
          title: b.private ? PRIVATE_CHAT_TITLE : b.input.slice(0, 70),
          // Lets clients group recents by section without fetching each conversation.
          mode: run.mode,
          createdAt: run.createdAt,
          reviewers: run.reviewers,
          ...(b.private && { private: true }),
        },
        a,
        tx,
      );
  }

  private async persist(a: Actor, b: CreateBody, run: any, binding: Binding, privacy: PrivacyOutcome) {
    const c = this.c;
    await c.store.transaction(async tx => {
      await this.ensureConversation(a, b, run, tx);
      await c.store.put('run', run, a, tx);
      await c.store.event(
        a,
        'run.created',
        b.private ? privateCreated(run) : createdEvent(b, run, binding),
        run.id,
        tx,
      );
      // Recheck after screening while run.created holds the workspace Trail lock.
      if (b.private) await this.privateChats.requireAvailable(a, await c.auth.policy(a, tx), tx);
      if (b.conversationId)
        requireValue(await conversationOpen(tx, a, b.conversationId), 'Conversation content has been erased', 409);
      await this.privacy.record(a, privacy, run.id, tx);
    });
  }
}

const createdEvent = (b: CreateBody, run: any, binding: Binding) => ({
  input: b.input,
  config: run.config,
  model: run.model,
  routing: run.routing,
  preset: b.preset,
  agent: run.agent,
  usecaseId: binding?.usecase.id,
  usecaseVersion: binding?.usecase.version,
});

/** A private run's Trail entry: that it ran, where and under which policy; no input, title or digest. */
const privateCreated = (run: any) => ({
  private: true,
  model: run.model,
  routing: run.routing,
  preset: run.preset,
  policyVersion: run.config.version,
});

/** What the run record keeps of an agent: identity and digests, never the prompt text. */
const frozenAgent = ({ id, version, instructionsDigest, tools, memory, maxOutputTokens }: AgentBinding) => ({
  id,
  version,
  instructionsDigest,
  tools,
  memory,
  ...(maxOutputTokens != null && { maxOutputTokens }),
});

// Agent system prompts stay out of the user-visible manifest; their digest still binds the configuration.
function promptRecord(preset: string, maxOutputTokens: number, agent?: AgentBinding) {
  const prompt = systemPrompt(preset, agent?.instructions, maxOutputTokens);
  return agent ? { sha256: digest(prompt) } : prompt;
}

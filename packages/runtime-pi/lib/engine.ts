import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { InMemoryCredentialStore, InMemoryModelsStore, type Message, type JsonObject } from '@earendil-works/pi-ai';
import type { EngineCallbacks, EngineInput, EngineResult, EngineRunner } from './contracts.ts';
import { admitProfile, redact, type AdmittedProfile } from './guard.ts';
import { piModel } from './models.ts';
import { PinResources } from './resources.ts';
import { AdmittedStream, emptyMessage } from './stream.ts';

/** Runs a governed turn through the Pi SDK agent loop with every ambient capability disabled. */
export class PinEngine implements EngineRunner {
  constructor(
    private readonly options: {
      allowTestProvider?: boolean;
      testToolCall?: { name: string; args: JsonObject; repeat?: boolean };
    } = {},
  ) {}

  async run(input: EngineInput, callbacks: EngineCallbacks): Promise<EngineResult> {
    const profile = admitProfile(input, this.options.allowTestProvider);
    const model = piModel(input, profile);
    const sessions = SessionManager.inMemory('/pin-governed-runtime');
    this.restoreHistory(sessions, input, model);
    const session = await this.createSession(input, profile, model, sessions);
    const admitted = new AdmittedStream(
      input,
      callbacks,
      profile.limits,
      input.route.location === 'test' ? this.options.testToolCall : undefined,
    );
    this.configureAgent(session, input, admitted);
    const unsubscribe = this.forwardEvents(session, input, callbacks);
    const abort = () => session.agent.abort();
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      await callbacks.onEvent('pi_session', {
        piSessionId: session.sessionId,
        restored: Boolean(input.sessionEntries),
      });
      await session.prompt(input.input, { expandPromptTemplates: false });
      if (admitted.failure) throw admitted.failure;
      input.signal?.throwIfAborted();
      return this.result(session, sessions, input, admitted);
    } finally {
      input.signal?.removeEventListener('abort', abort);
      unsubscribe();
      session.dispose();
    }
  }

  private async createSession(
    input: EngineInput,
    profile: AdmittedProfile,
    model: ReturnType<typeof piModel>,
    sessions: SessionManager,
  ) {
    const resources = new PinResources(input.preset, input.instructions, profile.limits.maxOutputTokens);
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    modelRuntime.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: model.api,
      apiKey: input.apiKey || 'pin-explicit-no-auth',
      models: [model],
    });
    const { session } = await createAgentSession({
      cwd: '/pin-governed-runtime',
      agentDir: '/pin-disabled-ambient-resources',
      model,
      scopedModels: [{ model, thinkingLevel: 'off' }],
      thinkingLevel: 'off',
      modelRuntime,
      resourceLoader: resources,
      tools: (input.tools ?? []).map(tool => tool.name),
      customTools: input.tools ?? [],
      noTools: 'builtin',
      sessionManager: sessions,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        cacheWarming: 'off',
        retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, timeoutMs: 45000 } },
      }),
    });
    return session;
  }

  private configureAgent(session: PiSession, input: EngineInput, admitted: AdmittedStream) {
    session.agent.streamFunction = (selected, context, options) => admitted.open(selected, context, options);
    session.agent.getApiKey = async () => input.apiKey || 'pin-explicit-no-auth';
    session.agent.toolExecution = 'sequential';
    let toolCount = 0;
    session.agent.beforeToolCall = async () => {
      if (++toolCount > 4) return { block: true, reason: 'Tool execution limit reached' };
      return undefined;
    };
  }

  private forwardEvents(session: PiSession, input: EngineInput, callbacks: EngineCallbacks) {
    return session.agent.subscribe(async event => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        await callbacks.onEvent('text_delta', { delta: redact(event.assistantMessageEvent.delta, input.apiKey) });
      } else if (
        ['agent_start', 'agent_end', 'turn_start', 'turn_end', 'tool_execution_start', 'tool_execution_end'].includes(
          event.type,
        )
      ) {
        await callbacks.onEvent(event.type, JSON.parse(redact(JSON.stringify(event), input.apiKey)));
      }
    });
  }

  private result(session: PiSession, sessions: SessionManager, input: EngineInput, admitted: AdmittedStream) {
    const last = session.agent.state.messages.filter(message => message.role === 'assistant').at(-1);
    if (last?.role !== 'assistant') throw new Error('Pi returned no assistant message');
    if (last.stopReason === 'error' || last.stopReason === 'aborted')
      throw new Error(redact(last.errorMessage || 'Model execution failed', input.apiKey));
    const output = redact(
      last.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join(''),
      input.apiKey,
    );
    return {
      output,
      piSessionId: session.sessionId,
      sessionEntries: redact(
        JSON.stringify({
          piSessionId: session.sessionId,
          entries: sessions.getEntries(),
          messages: sessions.buildSessionContext().messages,
        }),
        input.apiKey,
      ),
      attempts: admitted.attempts,
    };
  }

  private restoreHistory(sessions: SessionManager, input: EngineInput, model: ReturnType<typeof piModel>) {
    if (input.sessionEntries) {
      if (Buffer.byteLength(input.sessionEntries) > 250000) throw new Error('Saved Pi session exceeds limit');
      const saved = JSON.parse(input.sessionEntries) as { piSessionId?: string; messages?: Message[] };
      if (!Array.isArray(saved.messages)) throw new Error('Invalid saved Pi session');
      if (!saved.piSessionId || !/^[a-zA-Z0-9-]{1,80}$/.test(saved.piSessionId))
        throw new Error('Invalid saved Pi session identifier');
      sessions.newSession({ id: saved.piSessionId });
      for (const message of saved.messages) {
        // Rebuild system instructions and tools from the current authorized profile.
        if (message.role === 'system') continue;
        if (!['user', 'assistant', 'toolResult'].includes(message.role)) throw new Error('Invalid saved Pi message');
        sessions.appendMessage(message);
      }
      return;
    }
    for (const message of input.history ?? []) {
      if (message.role === 'user')
        sessions.appendMessage({ role: 'user', content: message.content, timestamp: Date.now() });
      else sessions.appendMessage({ ...emptyMessage(model), content: [{ type: 'text', text: message.content }] });
    }
  }
}

type PiSession = Awaited<ReturnType<typeof createAgentSession>>['session'];

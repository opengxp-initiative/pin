import { rootLogger } from './logging.ts';
import type { Store, Scope, Db } from './store.ts';
import { normalizeContent, type ModelContent } from './registry-model.ts';
import { makeRevision, newHead } from './registry.ts';

const bootstrapActor = (scope: Scope) => ({ id: 'bootstrap', workspace: scope.workspace });

const testRoute = {
  route: 'test',
  modelId: 'pin-test',
  endpoint: 'http://127.0.0.1/pin-test-provider',
  location: 'test',
  trust: 'none',
  provenanceKind: 'owned-artifact',
  provenance: 'Synthetic test stream; no inference and the endpoint is never contacted.',
  dataLocation: 'In-process only',
  contextWindowTokens: 32768,
  maxOutputTokens: 1024,
};

// The screening check needs hosted classification before storage. This fixture has no provider or key.
const screeningRoute = {
  ...testRoute,
  route: 'oq-screening',
  label: 'Synthetic screening check only',
  modelId: 'oq-screening',
  location: 'hosted',
  endpoint: 'https://screening.invalid/v1',
  dataLocation: 'No inference. Dispatch is disabled in this workspace.',
  inputPricePerMillion: 0,
  outputPricePerMillion: 0,
};

const deepseekRoute = {
  route: 'deepseek',
  modelId: 'deepseek-flash',
  endpoint: 'https://api.deepseek.com',
  providerProfile: 'deepseek',
  location: 'hosted',
  trust: 'provider-contract',
  provenanceKind: 'mutable-alias',
  credentialRef: 'deepseek',
  provenance: 'Provider model alias; underlying weights cannot be independently pinned. Synthetic data only.',
  dataLocation: 'DeepSeek hosted API; prompts leave the company boundary',
  inputPricePerMillion: 0.3,
  outputPricePerMillion: 1.2,
  // Provider documents a 1M window and 384K maximum output (api-docs.deepseek.com, checked 4 Oct 2026).
  // Output and input are capped far lower so one attempt's worst case stays small against the USD 5 demo budget.
  contextWindowTokens: 1_000_000,
  maxOutputTokens: 8192,
  maxInputTokens: 131072,
};

function localRoute(env: NodeJS.ProcessEnv) {
  return {
    route: 'local',
    modelId: env.PIN_LOCAL_MODEL,
    endpoint: env.PIN_LOCAL_ENDPOINT,
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance:
      env.PIN_LOCAL_PROVENANCE ??
      'Configured private runtime; endpoint location is operator-attested, weights not cryptographically attested',
    dataLocation: 'Operator-attested private company infrastructure',
    // Names a server-side secret file (PIN_CREDENTIAL_FILE_<NAME>); never the secret itself.
    credentialRef: env.PIN_LOCAL_CREDENTIAL_REF || undefined,
    // The served window is not attested here; conservative unless the operator states it. Editable by revision.
    contextWindowTokens: optionalInt(env.PIN_LOCAL_CONTEXT_WINDOW) ?? 32768,
    maxOutputTokens: optionalInt(env.PIN_LOCAL_MAX_OUTPUT_TOKENS) ?? 4096,
  };
}

const optionalInt = (value?: string) => (value ? Number(value) : undefined);

/**
 * Startup bootstrap. With an empty Registry it seeds `test` and `deepseek` as approved.
 * `PIN_LOCAL_*` seeds a missing `local` route as proposed; `PIN_LOCAL_APPROVED=1`
 * approves it only on that very first seed of the bootstrap workspace (compatibility with
 * pre-Registry deployments). Workspaces provisioned later never inherit that shortcut.
 * IQ/OQ uses an in-process test route and an inert screening fixture. Environment variables never change an entry.
 */
export type RegistrySeed = 'bootstrap' | 'workspace' | 'iq-oq';

export async function seedRegistry(
  store: Store,
  scope: Scope,
  env: NodeJS.ProcessEnv = process.env,
  joined?: Db,
  mode: RegistrySeed = 'workspace',
) {
  if (joined) return seedIn(store, scope, env, joined, mode);
  await store.exclusive(tx => seedIn(store, scope, env, tx, mode));
}

async function seedIn(store: Store, scope: Scope, env: NodeJS.ProcessEnv, tx: Db, mode: RegistrySeed) {
  const heads = await store.list('model', scope, tx);
  const first = heads.length === 0;
  if (first)
    await seedEntry(store, scope, tx, normalizeContent(testRoute), 'Bootstrap synthetic test route', 'bootstrap');
  if (mode === 'iq-oq') {
    if (first)
      await seedEntry(store, scope, tx, normalizeContent(screeningRoute), 'Synthetic screening check', 'bootstrap');
    return;
  }
  if (first) {
    await seedEntry(
      store,
      scope,
      tx,
      normalizeContent(deepseekRoute),
      'Bootstrap hosted comparison route (synthetic data only)',
      'bootstrap',
    );
  }
  if (!env.PIN_LOCAL_ENDPOINT || !env.PIN_LOCAL_MODEL || heads.some(head => head.route === 'local')) return;
  let content: ModelContent;
  try {
    content = normalizeContent(localRoute(env));
  } catch (error) {
    rootLogger()?.warn(
      { reason: (error as Error).message },
      'PIN_LOCAL_ENDPOINT/PIN_LOCAL_MODEL rejected by Registry validation',
    );
    return;
  }
  const approvedBy = first && mode === 'bootstrap' && env.PIN_LOCAL_APPROVED === '1' ? 'bootstrap-env' : undefined;
  await seedEntry(store, scope, tx, content, 'Seeded from PIN_LOCAL_* environment', approvedBy);
}

async function seedEntry(
  store: Store,
  scope: Scope,
  tx: Db,
  content: ModelContent,
  reason: string,
  approvedBy?: string,
) {
  const revision = makeRevision(bootstrapActor(scope), content, 1, reason, { bootstrap: true });
  const approved = approvedBy !== undefined;
  const state = approved
    ? {
        status: 'approved',
        decidedBy: approvedBy,
        approvedBy,
        decidedAt: revision.createdAt,
        decisionReason:
          approvedBy === 'bootstrap-env'
            ? 'Approved from PIN_LOCAL_APPROVED=1 on first seed; not a second-person Registry decision'
            : 'Seeded at bootstrap',
      }
    : { status: 'proposed' };
  await store.put('model-revision', revision, scope, tx);
  await store.put('model', newHead(revision, state), scope, tx);
  await store.event(bootstrapActor(scope), 'model.proposed', revision, undefined, tx);
  if (approved)
    await store.event(
      bootstrapActor(scope),
      'model.approved',
      { ...revision, decidedBy: approvedBy, approvedBy, decisionReason: state.decisionReason, supersedes: null },
      undefined,
      tx,
    );
}

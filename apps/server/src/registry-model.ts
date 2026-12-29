import { isIP } from 'node:net';
import { z } from 'zod';
import { reachOf } from './endpoint-network.ts';
import type { ResolvedModelRoute } from '@pin/core';
import { legacyLimits, limitBounds } from '@pin/runtime-pi';
import { requireValue, type RecordData, type Store, type Scope, type Db } from './store.ts';

export const routeKey = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'Route must be a lowercase slug of 2-40 characters');
const optionalText = z.string().trim().min(1).max(200).nullish();
const price = z.number().min(0).max(10000);
const tokens = (bound: { min: number; max: number }) => z.number().int().min(bound.min).max(bound.max);

export const contentSchema = z
  .object({
    route: routeKey,
    // Optional display name for UI pickers; never used for authorization or dispatch.
    label: z.string().trim().min(1).max(80).nullish(),
    modelId: z.string().trim().min(1).max(200),
    endpoint: z.string().trim().min(1).max(500),
    api: z.literal('openai-completions').default('openai-completions'),
    providerProfile: z.enum(['openai-compatible', 'deepseek']).default('openai-compatible'),
    location: z.enum(['company-private', 'hosted', 'test']),
    trust: z.enum(['operator-attested', 'provider-contract', 'none']),
    provenanceKind: z.enum(['owned-artifact', 'provider-snapshot', 'mutable-alias']),
    provenance: z.string().trim().min(10).max(2000),
    configuredItemId: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
    weightsDigest: optionalText,
    tokenizerDigest: optionalText,
    engine: optionalText,
    quantization: optionalText,
    hardwareClass: optionalText,
    dataLocation: z.string().trim().min(3).max(500),
    // Name of a server-side secret, never the secret itself.
    credentialRef: routeKey.nullish(),
    inputPricePerMillion: price.optional(),
    outputPricePerMillion: price.optional(),
    contextWindowTokens: tokens(limitBounds.contextWindowTokens).optional(),
    maxOutputTokens: tokens(limitBounds.maxOutputTokens).optional(),
    maxInputTokens: tokens(limitBounds.maxInputTokens).nullish(),
    maxInstructionTokens: tokens(limitBounds.maxInstructionTokens).optional(),
  })
  .strict();

export type ModelContent = ReturnType<typeof normalizeContent>;

/**
 * Shape and literal-address check at registration; the endpoint is never contacted here. A host name is resolved
 * and checked separately (`EndpointNetwork.check`), and again when a request is dispatched (`EndpointNetwork.client`).
 */
export function validateEndpoint(raw: string, location: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Object.assign(new Error('Endpoint is not a valid URL'), { statusCode: 400 });
  }
  requireValue(['http:', 'https:'].includes(url.protocol), 'Endpoint must use http or https');
  requireValue(!url.username && !url.password, 'Endpoint must not contain credentials');
  requireValue(!url.search && !url.hash, 'Endpoint must not contain a query or fragment');
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  // The WHATWG parser has already turned decimal, octal and hex IPv4 spellings into dotted form.
  const reach = isIP(host) ? reachOf(host) : host === 'localhost' ? 'loopback' : undefined;
  if (location === 'hosted') {
    requireValue(url.protocol === 'https:', 'Hosted endpoints must use https');
    requireValue(
      reach === undefined || reach === 'public',
      'Hosted endpoints cannot be loopback or private-network addresses',
    );
  }
  if (location === 'test') requireValue(reach === 'loopback', 'Test endpoints must be loopback');
  return url.href.replace(/\/$/, '');
}

/** Validates a full content set and returns the canonical stored shape (explicit nulls, fixed prices). */
export function normalizeContent(input: unknown) {
  const content = contentSchema.parse(input);
  requireValue(
    !content.configuredItemId || content.location === 'company-private',
    'A Tap configured item requires a company-private route',
  );
  const hosted = content.location === 'hosted';
  requireValue(
    !hosted || (content.inputPricePerMillion !== undefined && content.outputPricePerMillion !== undefined),
    'Hosted routes require input and output prices',
  );
  // Only a priced hosted route is admitted against the central budget; the shared demo key must never bypass it.
  requireValue(
    content.credentialRef !== 'deepseek' ||
      (hosted && content.inputPricePerMillion! > 0 && content.outputPricePerMillion! > 0),
    'The deepseek credential needs a hosted route with non-zero prices',
  );
  const limits = checkedLimits(content);
  return {
    route: content.route,
    label: content.label ?? null,
    modelId: content.modelId,
    endpoint: validateEndpoint(content.endpoint, content.location),
    api: content.api,
    providerProfile: content.providerProfile,
    location: content.location,
    trust: content.trust,
    provenanceKind: content.provenanceKind,
    provenance: content.provenance,
    ...(content.configuredItemId && { configuredItemId: content.configuredItemId }),
    weightsDigest: content.weightsDigest ?? null,
    tokenizerDigest: content.tokenizerDigest ?? null,
    engine: content.engine ?? null,
    quantization: content.quantization ?? null,
    hardwareClass: content.hardwareClass ?? null,
    dataLocation: content.dataLocation,
    credentialRef: content.credentialRef ?? null,
    inputPricePerMillion: content.inputPricePerMillion ?? 0,
    outputPricePerMillion: content.outputPricePerMillion ?? 0,
    ...limits,
  };
}

/** Unset limits take the values enforced before they were configurable; the set must leave room for input. */
function checkedLimits(content: z.infer<typeof contentSchema>) {
  const limits = withLegacyLimits(content);
  const room = limits.contextWindowTokens - limits.maxOutputTokens;
  requireValue(room >= limitBounds.maxInputTokens.min, 'maxOutputTokens must leave input room in the context window');
  requireValue(
    limits.maxInputTokens === null || limits.maxInputTokens <= room,
    'maxInputTokens cannot exceed the context window minus maxOutputTokens',
  );
  requireValue(
    limits.maxInstructionTokens < (limits.maxInputTokens ?? room),
    'maxInstructionTokens must be below the input limit',
  );
  return limits;
}

/** Limit fields of a revision; revisions stored before limits existed read as the legacy values. */
export function withLegacyLimits(revision: RecordData) {
  return {
    contextWindowTokens: revision.contextWindowTokens ?? legacyLimits.contextWindowTokens,
    maxOutputTokens: revision.maxOutputTokens ?? legacyLimits.maxOutputTokens,
    maxInputTokens: revision.maxInputTokens ?? legacyLimits.maxInputTokens,
    maxInstructionTokens: revision.maxInstructionTokens ?? legacyLimits.maxInstructionTokens,
  } as {
    contextWindowTokens: number;
    maxOutputTokens: number;
    maxInputTokens: number | null;
    maxInstructionTokens: number;
  };
}

export const headId = (route: string) => `model:${route}`;
export const revisionId = (route: string, version: number) => `model-rev:${route}:v${version}`;

/** jsonb does not preserve key order, so frozen routes are compared by sorted-key JSON. */
export function sameRoute(a: unknown, b: unknown) {
  const sorted = (_: string, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)))
      : value;
  return JSON.stringify(a, sorted) === JSON.stringify(b, sorted);
}

/** Key order is fixed so a frozen run manifest compares equal to a later resolution. */
export function toResolved(revision: RecordData): ResolvedModelRoute {
  return {
    route: revision.route,
    revisionId: revision.id,
    version: revision.version,
    modelId: revision.modelId,
    endpoint: revision.endpoint,
    api: revision.api,
    providerProfile: revision.providerProfile,
    location: revision.location,
    trust: revision.trust,
    provenanceKind: revision.provenanceKind,
    provenance: revision.provenance,
    dataLocation: revision.dataLocation,
    credentialRef: revision.credentialRef,
    ...(revision.configuredItemId && { configuredItemId: revision.configuredItemId }),
    weightsDigest: revision.weightsDigest,
    tokenizerDigest: revision.tokenizerDigest,
    engine: revision.engine,
    quantization: revision.quantization,
    hardwareClass: revision.hardwareClass,
    inputPricePerMillion: revision.inputPricePerMillion,
    outputPricePerMillion: revision.outputPricePerMillion,
    ...withLegacyLimits(revision),
  };
}

/** The route's currently approved revision, or 403. There is no fallback to another route. */
export async function resolveApproved(store: Store, scope: Scope, route: string, tx?: Db) {
  const head = await store.get('model', headId(route), scope, tx);
  requireValue(head && head.approvedVersion != null, 'Model route is not approved in the Registry', 403);
  const revision = await store.get('model-revision', revisionId(route, head.approvedVersion), scope, tx);
  requireValue(revision, 'Approved model revision is missing', 503);
  return toResolved(revision);
}

export async function listApproved(store: Store, scope: Scope) {
  const approved: ResolvedModelRoute[] = [];
  for (const head of await store.list('model', scope)) {
    if (head.approvedVersion != null) approved.push(await resolveApproved(store, scope, head.route));
  }
  return approved;
}

/** Human label for UI pickers, e.g. "DGX Spark · spark/default"; hosted routes always say hosted and paid. */
export function routeLabel(route: ResolvedModelRoute, label?: string | null) {
  const base = `${label ?? route.route} · ${route.modelId}`;
  if (route.location === 'hosted') return `${base} · hosted, paid`;
  return route.location === 'test' ? `${base} · synthetic test` : base;
}

/** Admitted against the budget (invariant 11): every hosted route, and any other route an operator has priced. */
export const chargesBudget = (route: ResolvedModelRoute) =>
  route.location === 'hosted' || route.inputPricePerMillion > 0 || route.outputPricePerMillion > 0;

/** Pricing for admission. A priced non-hosted route never counts against the shared demo credential's cap. */
export const admissionPricing = (route: ResolvedModelRoute) =>
  route.location === 'hosted' ? route : { ...route, credentialRef: route.credentialRef ?? `route:${route.route}` };

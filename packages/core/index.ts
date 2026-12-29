export type Role = 'admin' | 'employee' | 'reviewer';
export type Mode = 'chat' | 'documents' | 'apps';
export type ModelRoute = string;
export type ModelLocation = 'company-private' | 'hosted' | 'test';
export type ModelTrust = 'operator-attested' | 'provider-contract' | 'none';
export type ModelProvenanceKind = 'owned-artifact' | 'provider-snapshot' | 'mutable-alias';
export type ProviderProfile = 'openai-compatible' | 'deepseek';
/** One immutable Registry revision as resolved for dispatch; frozen into the run manifest. */
export interface ResolvedModelRoute {
  route: ModelRoute;
  revisionId: string;
  version: number;
  modelId: string;
  endpoint: string;
  api: 'openai-completions';
  providerProfile: ProviderProfile;
  location: ModelLocation;
  trust: ModelTrust;
  provenanceKind: ModelProvenanceKind;
  provenance: string;
  dataLocation: string;
  credentialRef: string | null;
  configuredItemId?: string;
  weightsDigest: string | null;
  tokenizerDigest: string | null;
  engine: string | null;
  quantization: string | null;
  hardwareClass: string | null;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  /** Token limits approved with the revision; they bound context assembly, output and budget reservation. */
  contextWindowTokens: number;
  maxOutputTokens: number;
  /** Explicit input cap; null derives it from the window minus the output cap. */
  maxInputTokens: number | null;
  /** Largest system prompt (preset or agent instructions) the route accepts. */
  maxInstructionTokens: number;
}
/**
 * Parts of administration a person may hold without being a full administrator. A full administrator (`role:
 * 'admin'`) holds every area and alone assigns areas. None of them grants access to chats.
 */
export const adminAreas = ['people', 'security', 'models', 'budgets', 'quality', 'integrations'] as const;
export type AdminArea = (typeof adminAreas)[number];
export interface Actor {
  id: string;
  name: string;
  role: Role;
  /** Duty roles assigned by an administrator; they grant no access to chats. */
  roles?: ('privacy' | 'legal' | 'qa')[];
  /** Administration areas held without the full administrator role. */
  adminAreas?: AdminArea[];
  workspace: string;
  scopes: string[];
  /** The tenant-level person behind this workspace record; equals `id` in the person's home workspace. */
  personId?: string;
}
export interface Policy {
  version: number;
  localOnly: boolean;
  models: ModelRoute[];
  presets: string[];
  tools: string[];
  destinations: string[];
  /** Route used when a run is created without an explicit model; unset modes use the fallback order. */
  defaultModels?: Partial<Record<Mode, ModelRoute>>;
  /** Private chat: on unless an administrator turns it off; idle minutes before its content is erased. */
  privateChat?: { enabled: boolean; maxIdleMinutes?: number };
}
export interface Run {
  id: string;
  usecaseId?: string;
  usecaseVersion?: number;
  reviewers?: string[];
  conversationId: string;
  actorId: string;
  workspace: string;
  mode: Mode;
  model: ModelRoute;
  preset: string;
  status: 'queued' | 'running' | 'completed' | 'cancelled' | 'interrupted' | 'failed';
  config: Policy;
  input: string;
  output: string;
  /** Text shown before the run ended without its full answer; incomplete by definition. */
  partialOutput?: string;
  /** How often the owner resumed this run after an interruption. */
  resumeCount?: number;
  createdAt: string;
  piSessionId?: string;
  error?: string;
  /** The conversation key was destroyed: input and output read as empty. */
  erased?: boolean;
  /** A private chat run: never listed, searched or exported, and erased when the chat ends. */
  private?: boolean;
  /** Screening outcome before dispatch: decision and kind counts, never the matched text. */
  privacy?: {
    decision: 'allow' | 'warn' | 'mask' | 'block';
    masked: boolean;
    counts: Record<string, number>;
    rulesVersion: number;
    location: 'hosted' | 'private';
  };
}
/** A run in one of these states may still produce output; every other state is terminal. */
export const activeRunStatuses: readonly Run['status'][] = ['queued', 'running'];
export const isActiveRun = (run: { status?: unknown }) =>
  (activeRunStatuses as readonly unknown[]).includes(run.status);
/**
 * Writes the server de-duplicates by `Idempotency-Key`: a client may resend one with the same key after a lost
 * response and gets the first outcome. The server stores that outcome, so a write whose response carries a secret
 * (an API key, a webhook secret) is never on this list and is never resent automatically.
 */
export const isIdempotentWrite = (method: string, path: string) =>
  ['POST', 'PUT', 'DELETE'].includes(method.toUpperCase()) &&
  /^\/api\/v1\/(runs|proposals|commands|policy|testsets|evaluations|agents|usecases)(\/|$)/.test(path);
export interface ExtractionInfo {
  engine: string;
  version: string;
  ocrUsed: boolean;
  language: string | null;
  confidence: number | null;
  lowConfidence: boolean;
  pages: number | null;
  trackedChanges?: number;
}
export interface Source {
  id: string;
  runId: string;
  name: string;
  digest: string;
  text: string;
  extraction: string;
  extractionInfo?: ExtractionInfo;
  deviceId?: string;
  grantId?: string;
  relativePath?: string;
}
export interface Proposal {
  id: string;
  runId: string;
  kind: 'document' | 'fixture';
  digest: string;
  content: string;
  destination: string;
  format?: 'md' | 'docx';
  sourceIds: string[];
  sourceDigests: string[];
  destinationDigest: string | null;
  deviceId?: string;
  grantId?: string;
  folderLabel?: string;
  status: 'pending' | 'approved' | 'rejected' | 'executing' | 'succeeded' | 'uncertain' | 'failed' | 'superseded';
  reviewedBy?: string;
  revisionOf?: string;
  supersededBy?: string;
  commandId?: string;
}
export interface Event {
  seq: number;
  runId: string;
  type: string;
  data: unknown;
  createdAt: string;
  /** Sealed chat fields can no longer be decrypted. */
  erased?: boolean;
}
export * from './lib/purposes.ts';
export * from './lib/canonical.ts';

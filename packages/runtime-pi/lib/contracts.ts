import type { TapReceipt } from './tap-identity.ts';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ModelRoute, ResolvedModelRoute } from '@pin/core';

export interface EngineInput {
  runId: string;
  input: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Registry route key; `route` is the resolved approved revision supplied by the server. */
  model: ModelRoute;
  route: ResolvedModelRoute;
  preset: string;
  /** Approved agent instructions; only valid with the `agent` preset. */
  instructions?: string;
  /** Lower output cap frozen for this run (agent or request); the route cap still applies when higher. */
  maxOutputTokens?: number;
  signal?: AbortSignal;
  apiKey?: string;
  /**
   * Egress gateway base for this route (`<gateway>/<host><endpoint path>`). When set, requests go there instead of
   * the route endpoint and the gateway holds the provider credential, so `apiKey` is absent.
   */
  dispatchBaseUrl?: string;
  /**
   * HTTP client for direct dispatch. The server passes one that resolves each host itself and connects only to
   * addresses it has checked; absent, the ordinary fetch is used. The Pi engine's own HTTP client cannot take one and
   * ignores it.
   */
  fetch?: typeof fetch;
  tools?: ToolDefinition[];
  sessionEntries?: string;
}

export interface EngineAttempt {
  id: string;
  runId: string;
  model: ModelRoute;
  inputTokensBound: number;
  outputTokensBound: number;
  turn: number;
}

export interface EngineSettlement extends TapReceipt {
  id: string;
  outcome: 'completed' | 'failed' | 'uncertain' | 'cancelled';
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd?: number;
}

/** What the server returns once an attempt is admitted (reserved or recorded): the signed admission ticket. */
export interface EngineAdmission {
  ticket: string;
}

export interface EngineCallbacks {
  onEvent(type: string, data: unknown): Promise<void>;
  /** Admits one model attempt. No ticket, no dispatch: both engines refuse to send without one. */
  onAttempt(attempt: EngineAttempt): Promise<EngineAdmission>;
  onSettlement(settlement: EngineSettlement): Promise<void>;
}

export interface EngineRunner {
  run(input: EngineInput, callbacks: EngineCallbacks): Promise<EngineResult>;
}

export interface EngineResult {
  output: string;
  piSessionId: string;
  sessionEntries: string;
  attempts: number;
}

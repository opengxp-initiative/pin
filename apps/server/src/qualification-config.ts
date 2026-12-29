import { engineIdentity, runLimits, systemPrompt, type RunLimits, type RuntimeEngineName } from '@pin/runtime-pi';
import type { ResolvedModelRoute } from '@pin/core';
import { digest } from './store.ts';
import { jsonDigest } from './manifest-digest.ts';

/** Runtime settings every run manifest freezes: the route's limits plus fixed loop settings.
 * A change here changes every qualified configuration digest. */
export const runtimeParameters = (limits: RunLimits) => ({
  ...limits,
  maxModelTurns: 2,
  compaction: false,
  retries: 0,
});
/** The engine identity (config `runtimeEngine`, PIN_RUNTIME_ENGINE); switching engines requires requalification. */
export const engineVersion = (engine: RuntimeEngineName) => engineIdentity[engine];
export const softwareVersion = 'Pin0.1.0';
export const schemaVersion = 'api/v1@0.1.0';

export function toolsFor(mode: string) {
  return mode === 'chat' ? [] : mode === 'documents' ? ['source_search'] : ['fixture_lookup'];
}

export type ReplayClass = 'safe' | 'unsafe';

/**
 * Whether an interrupted run that already started a tool may be run again. Set here by Pin, never by a tool or a
 * model; a tool missing here is `unsafe`. `safe` only for reads with no effect outside Pin's own Trail: writes go
 * through approved commands, which are never replayed.
 */
const toolReplay: Record<string, ReplayClass> = {
  // Reads retained sources of this run.
  source_search: 'safe',
  // Reads a synthetic record from the approved fixture API; the lookup never writes.
  fixture_lookup: 'safe',
};

/** Replay classes frozen into a run at creation. Kept out of the configuration hash: they gate recovery only. */
export const replayClasses = (tools: string[]) =>
  Object.fromEntries(tools.map(tool => [tool, toolReplay[tool] ?? 'unsafe'])) as Record<string, ReplayClass>;

/**
 * What a qualification result is bound to: the exact Registry revision plus everything that shapes the
 * model's behaviour for a use case. Policy and use-case version are left out on purpose: they do not change
 * what the model receives, and acceptance criteria are bound separately by their own digest.
 */
export function qualifiedConfig(route: ResolvedModelRoute, mode: string, preset: string, engine: RuntimeEngineName) {
  const limits = runLimits(route);
  return {
    route,
    mode,
    preset,
    promptDigest: digest(systemPrompt(preset, undefined, limits.maxOutputTokens)),
    parameters: runtimeParameters(limits),
    tools: toolsFor(mode),
    engine: engineVersion(engine),
    software: softwareVersion,
  };
}

export function configDigest(route: ResolvedModelRoute, mode: string, preset: string, engine: RuntimeEngineName) {
  return jsonDigest(qualifiedConfig(route, mode, preset, engine));
}

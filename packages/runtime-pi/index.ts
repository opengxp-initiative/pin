export { PinEngine } from './lib/engine.ts';
export { PinLoopEngine } from './lib/loop-engine.ts';
export { createEngine, engineIdentity, runtimeEngineName } from './lib/engines.ts';
export type { RuntimeEngineName } from './lib/engines.ts';
export type {
  EngineInput,
  EngineCallbacks,
  EngineAttempt,
  EngineAdmission,
  EngineSettlement,
  EngineResult,
  EngineRunner,
} from './lib/contracts.ts';
export { FixtureConnector } from './lib/fixture.ts';
export type { FixtureRecord, FixtureWrite, FixtureReceipt } from './lib/fixture.ts';

export { PinResources } from './lib/resources.ts';
export { systemPrompt } from './lib/prompts.ts';
export {
  legacyLimits,
  limitBounds,
  runLimits,
  estimateTokens,
  requireContextFits,
  requireInstructionsFit,
  ContextLimitError,
} from './lib/limits.ts';
export type { RunLimits } from './lib/limits.ts';
// Issuing side only; the verifier (the egress gateway's rule, mirrored for test stand-ins) is in `./testing`.
export { TicketSigner, destinationOf } from './lib/admission-ticket.ts';
export type { TicketIssue } from './lib/admission-ticket.ts';

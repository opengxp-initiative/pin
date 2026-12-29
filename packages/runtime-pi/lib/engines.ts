import type { EngineRunner } from './contracts.ts';
import { PinEngine } from './engine.ts';
import { PinLoopEngine } from './loop-engine.ts';
import type { TestToolCall } from './test-provider.ts';

export type RuntimeEngineName = 'pi' | 'pin';

/** Recorded in every run manifest, so a change of engine changes the configuration digest. */
export const engineIdentity: Record<RuntimeEngineName, string> = {
  pi: '@earendil-works/pi-coding-agent@1.10.0',
  pin: '@pin/runtime-pi/loop@0.1.0',
};

/** Parses `PIN_RUNTIME_ENGINE`, which the server's config reads; unset means Pi. Anything else stops startup. */
export function runtimeEngineName(value: string | undefined): RuntimeEngineName {
  if (value === undefined || value === '' || value === 'pi') return 'pi';
  if (value === 'pin') return 'pin';
  throw new Error('PIN_RUNTIME_ENGINE must be "pi" or "pin"');
}

export function createEngine(
  name: RuntimeEngineName,
  options: { allowTestProvider?: boolean; testToolCall?: TestToolCall } = {},
): EngineRunner {
  return name === 'pin'
    ? new PinLoopEngine(options)
    : new PinEngine(options as ConstructorParameters<typeof PinEngine>[0]);
}

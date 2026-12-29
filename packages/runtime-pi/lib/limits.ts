import type { ResolvedModelRoute } from '@pin/core';

/** What every route was held to before the Registry carried limits; legacy revisions resolve to these. */
export const legacyLimits = {
  contextWindowTokens: 32768,
  maxOutputTokens: 1024,
  maxInputTokens: null,
  maxInstructionTokens: 4096,
} as const;

/** Sane bounds for admin-configured values; the Registry schema enforces them. */
export const limitBounds = {
  contextWindowTokens: { min: 1024, max: 2_000_000 },
  maxOutputTokens: { min: 16, max: 400_000 },
  maxInputTokens: { min: 256, max: 2_000_000 },
  maxInstructionTokens: { min: 64, max: 32_768 },
} as const;

export interface RunLimits {
  contextWindowTokens: number;
  /** Effective cap for this run: the route cap, lowered by an agent or request cap, never raised. */
  maxOutputTokens: number;
  maxInputTokens: number;
  maxInstructionTokens: number;
}

type RouteLimits = Pick<
  ResolvedModelRoute,
  'contextWindowTokens' | 'maxOutputTokens' | 'maxInputTokens' | 'maxInstructionTokens'
>;

export function runLimits(route: RouteLimits, ...lowerCaps: Array<number | null | undefined>): RunLimits {
  const window = route.contextWindowTokens ?? legacyLimits.contextWindowTokens;
  const routeOutput = route.maxOutputTokens ?? legacyLimits.maxOutputTokens;
  const output = Math.min(routeOutput, ...lowerCaps.filter((cap): cap is number => typeof cap === 'number'));
  const derivedInput = window - output;
  return {
    contextWindowTokens: window,
    maxOutputTokens: output,
    maxInputTokens: Math.min(route.maxInputTokens ?? derivedInput, derivedInput),
    maxInstructionTokens: route.maxInstructionTokens ?? legacyLimits.maxInstructionTokens,
  };
}

/**
 * Tokenizer-free estimate: about three UTF-8 bytes per token for prose and code. It decides refusal only;
 * budget reservations keep the byte count, which never undercounts tokens.
 */
export function estimateTokens(text: string) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

export class ContextLimitError extends Error {
  readonly statusCode = 413;
}

export function requireContextFits(text: string, limits: RunLimits, what = 'Model context') {
  const estimated = estimateTokens(text);
  if (estimated > limits.maxInputTokens)
    throw new ContextLimitError(
      `${what} is about ${estimated} tokens and exceeds this route's input limit of ${limits.maxInputTokens} tokens ` +
        `(context window ${limits.contextWindowTokens}, output cap ${limits.maxOutputTokens}). ` +
        'Nothing was cut or sent; shorten the input or sources, or use a route with a larger window.',
    );
}

export function requireInstructionsFit(prompt: string, limits: RunLimits) {
  const estimated = estimateTokens(prompt);
  if (estimated > limits.maxInstructionTokens)
    throw new ContextLimitError(
      `System instructions are about ${estimated} tokens and exceed this route's instruction limit of ` +
        `${limits.maxInstructionTokens} tokens.`,
    );
}

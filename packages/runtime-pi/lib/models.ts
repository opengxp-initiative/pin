import type { Model } from '@earendil-works/pi-ai';
import type { EngineInput } from './contracts.ts';
import type { AdmittedProfile } from './guard.ts';

/** Pi model description for an admitted route; limits come from the approved Registry revision. */
export function piModel(input: EngineInput, profile: AdmittedProfile): Model<'openai-completions'> {
  const { route } = input;
  const price = route.inputPricePerMillion;
  return {
    id: route.modelId,
    name: `${route.route} (${route.location}, ${route.provenanceKind})`,
    api: route.api,
    provider: `pin-${route.route}`,
    baseUrl: profile.baseUrl,
    reasoning: false,
    input: ['text'],
    contextWindow: profile.limits.contextWindowTokens,
    maxTokens: profile.limits.maxOutputTokens,
    cost: { input: price, output: route.outputPricePerMillion, cacheRead: price * 0.1, cacheWrite: price },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      supportsStrictMode: false,
      maxTokensField: 'max_tokens',
    },
  };
}

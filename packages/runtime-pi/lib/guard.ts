import type { EngineAdmission, EngineInput } from './contracts.ts';
import { systemPrompt } from './prompts.ts';
import { requireInstructionsFit, runLimits, type RunLimits } from './limits.ts';

const builtinTools = ['bash', 'powershell', 'read', 'write', 'edit', 'grep', 'find', 'ls'];

export interface AdmittedProfile {
  limits: RunLimits;
  baseUrl: string;
  systemPrompt: string;
}

/** Checks shared by both engines; nothing is admitted or dispatched before they pass. */
export function admitProfile(input: EngineInput, allowTestProvider = false): AdmittedProfile {
  if (input.route?.location === 'test' && !allowTestProvider) throw new Error('Test provider is disabled');
  if (!input.route) throw new Error('Registry-resolved model route is required');
  if (input.tools?.some(tool => builtinTools.includes(tool.name)))
    throw new Error('Built-in filesystem and shell tools are forbidden');
  input.signal?.throwIfAborted();
  const baseUrl = endpointOf(input);
  const limits = runLimits(input.route, input.maxOutputTokens);
  const prompt = systemPrompt(input.preset, input.instructions, limits.maxOutputTokens);
  requireInstructionsFit(prompt, limits);
  return { limits, baseUrl, systemPrompt: prompt };
}

/** No admission ticket, no dispatch (invariant 11): the attempt was admitted but is not sent. */
export function admittedTicket(admission: EngineAdmission | void) {
  const ticket = admission?.ticket;
  if (typeof ticket !== 'string' || !ticket)
    throw new Error('Dispatch refused: the attempt carries no admission ticket');
  return ticket;
}

export function redact(value: string, apiKey?: string) {
  return apiKey ? value.replaceAll(apiKey, '[redacted]') : value;
}

function endpointOf(input: EngineInput) {
  const { route } = input;
  if (route.route !== input.model) throw new Error('Resolved route does not match the requested route');
  if (route.api !== 'openai-completions') throw new Error('Unsupported model API');
  const endpoint = new URL(input.dispatchBaseUrl ?? route.endpoint);
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error('Invalid configured model endpoint');
  }
  // Behind the egress gateway the credential is the gateway's, never this process's.
  if (route.credentialRef && !input.apiKey && !input.dispatchBaseUrl)
    throw new Error('Model credential is not configured');
  return endpoint.href.replace(/\/$/, '');
}

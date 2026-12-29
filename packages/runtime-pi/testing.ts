// Test entry point: shared fixtures that run every engine through the same cases (package tests, the server's
// model-limit tests and the engine benchmark). Never imported by production code.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ResolvedModelRoute } from '@pin/core';
import { generateKeyPairSync } from 'node:crypto';
import type { EngineAttempt, EngineCallbacks, EngineRunner, EngineSettlement } from './lib/contracts.ts';
import { NonceCache, TicketError, TicketSigner, checkTicketRequest, verifyTicket } from './lib/admission-ticket.ts';
import { createEngine, type RuntimeEngineName } from './lib/engines.ts';
import type { TestToolCall } from './lib/test-provider.ts';

export type { TestToolCall };
/** The ticket verifier: the egress gateway's rule (crates/pin-gateway), mirrored here for test stand-ins. */
export {
  TICKET_HEADER,
  TICKET_TTL_SECONDS,
  CLOCK_SKEW_SECONDS,
  TicketError,
  NonceCache,
  verifyTicket,
  checkTicketRequest,
  ticketKeyId,
} from './lib/admission-ticket.ts';
export type { AdmissionTicketFields } from './lib/admission-ticket.ts';
/** The Pin loop's tool table (name mapping, argument checks), tested directly. */
export { LoopTools } from './lib/loop-tools.ts';

export const baseRoute: ResolvedModelRoute = {
  route: 'test',
  revisionId: 'model-rev:test:v1',
  version: 1,
  modelId: 'pin-test',
  endpoint: 'http://127.0.0.1/pin-test-provider',
  api: 'openai-completions',
  providerProfile: 'openai-compatible',
  location: 'test',
  trust: 'none',
  provenanceKind: 'owned-artifact',
  provenance: 'synthetic test stream; no inference',
  dataLocation: 'in-process',
  credentialRef: null,
  weightsDigest: null,
  tokenizerDigest: null,
  engine: null,
  quantization: null,
  hardwareClass: null,
  inputPricePerMillion: 0,
  outputPricePerMillion: 0,
  contextWindowTokens: 32768,
  maxOutputTokens: 1024,
  maxInputTokens: null,
  maxInstructionTokens: 4096,
};
export const testRoute = { model: 'test', route: baseRoute };

export const engineNames: RuntimeEngineName[] = ['pi', 'pin'];

export function engine(
  name: RuntimeEngineName,
  options: { allowTestProvider?: boolean; testToolCall?: TestToolCall } = {},
) {
  return createEngine(name, options) as EngineRunner;
}

/** Stands in for the server's issuer: one Ed25519 key for the whole runtime suite. */
export const testSigner = new TicketSigner(generateKeyPairSync('ed25519').privateKey);
export const testTicketKeys = new Map([[testSigner.keyId, testSigner.publicKey]]);

/**
 * Records the callback order, checks every attempt reserves the expected output cap and, like the server, returns a
 * signed admission ticket for the route after admitting the attempt.
 */
export function recorder(expectedOutput = 1024, route: ResolvedModelRoute = baseRoute) {
  const log: string[] = [];
  const tickets: string[] = [];
  const attempts: EngineAttempt[] = [];
  const settlements: EngineSettlement[] = [];
  const events: Array<{ type: string; data: unknown }> = [];
  const callbacks: EngineCallbacks = {
    onEvent: async (type, data) => {
      log.push(type);
      events.push({ type, data });
    },
    onAttempt: async attempt => {
      assert.equal(attempt.outputTokensBound, expectedOutput);
      assert.ok(attempt.inputTokensBound >= 4096);
      attempts.push(attempt);
      log.push('admitted');
      const ticket = testSigner.issue({
        run: attempt.runId,
        attempt: attempt.id,
        turn: attempt.turn,
        reservation: attempt.id,
        route,
        maxTokens: expectedOutput,
        maxBodyBytes: attempt.inputTokensBound,
      });
      tickets.push(ticket);
      return { ticket };
    },
    onSettlement: async settlement => {
      settlements.push(settlement);
      log.push('settled');
    },
  };
  return { log, attempts, settlements, events, tickets, callbacks };
}

/**
 * Event order for parity comparison: session naming is engine-specific, and Pi delivers a buffered test
 * stream's deltas to subscribers after settlement, so settlements are compared by count instead.
 */
export function eventShape(log: string[]) {
  return log
    .filter(type => type !== 'settled')
    .map(type => (type === 'pi_session' || type === 'runtime_session' ? 'session' : type));
}

export interface FakeTurn {
  configuredItemId?: string;
  text?: string;
  toolCall?: { id: string; name: string; args: string };
  usage?: { prompt_tokens: number; completion_tokens: number };
  /** Non-200 status: the provider rejects the call with a JSON error body. */
  status?: number;
}

/**
 * Loopback OpenAI-compatible server; scripted turns repeat in order so each engine sees the same script. Like the
 * egress gateway, it verifies every request's admission ticket against the request; `ticketVerdicts` holds `ok` or
 * the refusal reason per request (it still answers, so the engines' own behaviour stays observable).
 */
export async function fakeCompletions(turns: FakeTurn[]) {
  const requests: Array<Record<string, any>> = [];
  const ticketVerdicts: string[] = [];
  const tickets: Array<string | undefined> = [];
  const nonces = new NonceCache();
  let index = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return;
    }
    const body = Buffer.concat(chunks);
    // A client that gives up mid-request (a refused or cancelled dispatch) leaves no complete body to answer.
    if (!req.complete || body.length === 0) return void res.destroy();
    requests.push(JSON.parse(body.toString('utf8')));
    const header = req.headers['pin-admission-ticket'];
    tickets.push(typeof header === 'string' ? header : undefined);
    ticketVerdicts.push(ticketVerdict(header, req, body, nonces));
    const turn = turns[index++ % turns.length];
    if (turn.configuredItemId) res.setHeader('X-Tap-Configured-Item-Id', turn.configuredItemId);
    if (turn.status) {
      res.writeHead(turn.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Synthetic provider failure', type: 'server_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunksFor(turn)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    requests,
    ticketVerdicts,
    tickets,
    endpoint: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function chunksFor(turn: FakeTurn) {
  const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake' };
  const choice = (delta: object, finish: string | null) => ({
    ...base,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const chunks: object[] = [choice({ role: 'assistant', content: '' }, null)];
  if (turn.text) for (const part of turn.text.match(/.{1,5}/gs) ?? []) chunks.push(choice({ content: part }, null));
  if (turn.toolCall) {
    const { id, name, args } = turn.toolCall;
    chunks.push(choice({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }, null));
    for (const part of args.match(/.{1,4}/gs) ?? [])
      chunks.push(choice({ tool_calls: [{ index: 0, function: { arguments: part } }] }, null));
  }
  chunks.push(choice({}, turn.toolCall ? 'tool_calls' : 'stop'));
  const usage = turn.usage ?? { prompt_tokens: 40, completion_tokens: 8 };
  chunks.push({
    ...base,
    choices: [],
    usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
  });
  return chunks;
}

function ticketVerdict(header: string | string[] | undefined, req: IncomingMessage, body: Buffer, nonces: NonceCache) {
  try {
    const fields = verifyTicket(typeof header === 'string' ? header : undefined, { keys: testTicketKeys, nonces });
    checkTicketRequest(fields, { host: req.headers.host ?? '', method: req.method ?? '', path: req.url ?? '', body });
    return 'ok';
  } catch (error) {
    if (error instanceof TicketError) return error.reason;
    throw error;
  }
}

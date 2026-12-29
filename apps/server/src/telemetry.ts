import { context, SpanKind, SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BatchSpanProcessor, NodeTracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace-node';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

/**
 * Opt-in OpenTelemetry for operational spans only: HTTP requests (route pattern, status), database timing (verb and
 * table name, never SQL text with values or parameters), worker ticks and model attempts (route id, latency, token
 * counts). Span attributes are set only by this file, from a fixed list, and never from request or model content, so
 * nothing here can carry prompts, outputs, document text, names, emails or tokens. No auto-instrumentation: nothing
 * patches Node modules. The Trail stays the record of inference.
 */

/** Reads PIN_OTEL_ENABLED, OTEL_EXPORTER_OTLP_ENDPOINT and PIN_OTEL_ALLOWED_HOSTS (comma-separated host or host:port the exporter may contact, invariant 12). */
export type TelemetryEnv = Record<string, string | undefined>;

/** Returns the endpoint URL when telemetry is enabled and allowed; throws on a configuration that must not run. */
export function resolveEndpoint(env: TelemetryEnv): URL | undefined {
  if (env.PIN_OTEL_ENABLED !== '1') return undefined;
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) throw new Error('PIN_OTEL_ENABLED=1 requires OTEL_EXPORTER_OTLP_ENDPOINT');
  const url = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('OTLP endpoint must be http or https');
  if (url.username || url.password) throw new Error('OTLP endpoint must not embed credentials');
  const allowed = (env.PIN_OTEL_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(url.host.toLowerCase()) && !allowed.includes(url.hostname.toLowerCase()))
    throw new Error(`OTLP endpoint host ${url.host} is not in PIN_OTEL_ALLOWED_HOSTS`);
  return url;
}

// Static SQL only: a verb and a plain identifier. Anything unexpected becomes "other".
function statementName(text: unknown): string {
  if (typeof text !== 'string') return 'other';
  const sql = text.trim();
  const verb = /^(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|WITH|SET|SHOW|LOCK)\b/i
    .exec(sql)?.[1]
    ?.toUpperCase();
  if (!verb) return 'other';
  const table = /\b(?:FROM|INTO|UPDATE)\s+([a-z_][a-z0-9_]*)\b/i.exec(sql)?.[1]?.toLowerCase();
  return table && verb !== 'SET' ? `${verb} ${table}` : verb;
}

export class Telemetry {
  private tracer: Tracer;
  private constructor(private provider: NodeTracerProvider) {
    this.tracer = provider.getTracer('pin');
  }

  /** `exporter` is for tests, which capture spans in memory; production always uses the allowlisted OTLP endpoint. */
  static create(env: TelemetryEnv, exporter?: SpanExporter): Telemetry | undefined {
    const url = exporter ? undefined : resolveEndpoint(env);
    if (!exporter && !url) return undefined;
    process.env.OTEL_SERVICE_NAME ??= 'pin';
    const target =
      exporter ?? new OTLPTraceExporter({ url: `${url!.origin}${url!.pathname.replace(/\/$/, '')}/v1/traces` });
    const provider = new NodeTracerProvider({ spanProcessors: [new BatchSpanProcessor(target)] });
    provider.register();
    return new Telemetry(provider);
  }

  /** Request spans: parent of the database spans of the same request. */
  instrumentHttp(app: FastifyInstance) {
    const spans = new WeakMap<object, Span>();
    app.addHook('onRequest', (req, _reply, done) => {
      const route = req.routeOptions?.url ?? 'unmatched';
      const span = this.tracer.startSpan(`${req.method} ${route}`, {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': req.method, 'http.route': route },
      });
      spans.set(req, span);
      context.with(trace.setSpan(context.active(), span), done);
    });
    app.addHook('onResponse', async (req, reply) => {
      const span = spans.get(req);
      if (!span) return;
      span.setAttribute('http.response.status_code', reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    });
  }

  /** Times `query` on the pool and on every client it hands out (transactions use clients). */
  instrumentPool(pool: pg.Pool) {
    const wrap = (target: any) => {
      const original = target.query.bind(target);
      target.query = (...args: any[]) => {
        const first = args[0];
        const span = this.tracer.startSpan(statementName(typeof first === 'string' ? first : first?.text), {
          kind: SpanKind.CLIENT,
          attributes: { 'db.system.name': 'postgresql' },
        });
        const done = () => span.end();
        const result = original(...args);
        if (typeof result?.then === 'function') result.then(done, done);
        else done();
        return result;
      };
    };
    wrap(pool);
    const connect = pool.connect.bind(pool) as (...a: any[]) => any;
    (pool as any).connect = (...args: any[]) => {
      if (typeof args[0] === 'function') return connect(...args);
      return connect().then((client: any) => {
        if (!client.pinTraced) {
          client.pinTraced = true;
          wrap(client);
        }
        return client;
      });
    };
  }

  /** Wraps a worker's tick so each run is one span; errors mark it but still propagate to the worker's logging. */
  traced(worker: string, tick: () => Promise<unknown>) {
    return async () => {
      const span = this.tracer.startSpan(`worker.tick ${worker}`, { attributes: { 'pin.worker': worker } });
      try {
        return await context.with(trace.setSpan(context.active(), span), tick);
      } catch (e) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw e;
      } finally {
        span.end();
      }
    };
  }

  /** One span per model attempt, after settlement. Only the route id, latency and token counts. */
  modelAttempt(attempt: {
    routeId: string;
    startedAt: number;
    inputTokens?: number;
    outputTokens?: number;
    outcome: string;
  }) {
    const span = this.tracer.startSpan('model.attempt', {
      startTime: attempt.startedAt,
      attributes: {
        'pin.model.route': attempt.routeId,
        'pin.model.outcome': attempt.outcome,
        ...(attempt.inputTokens === undefined ? {} : { 'pin.model.input_tokens': attempt.inputTokens }),
        ...(attempt.outputTokens === undefined ? {} : { 'pin.model.output_tokens': attempt.outputTokens }),
      },
    });
    span.end();
  }

  flush() {
    return this.provider.forceFlush();
  }

  async shutdown() {
    await this.provider.shutdown();
  }
}

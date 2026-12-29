import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import staticFiles from '@fastify/static';
import { resolve } from 'node:path';
import { access } from 'node:fs/promises';
import { FixtureConnector } from '@pin/runtime-pi';
import { installRateLimits, proxyTrust } from './rate-limits.ts';
import { installSecurityHeaders } from './http-security.ts';
import { defaultBodyLimit } from './body-limits.ts';
import type { SpanExporter } from '@opentelemetry/sdk-trace-node';
import { Telemetry } from './telemetry.ts';
import { logWorkerError, loggerOptions, requestLogging, setRootLogger } from './logging.ts';
import type { Writable } from 'node:stream';
import { idempotency } from './idempotency.ts';
import { randomUUID } from 'node:crypto';
import { gatewayRoutes } from './gateway.ts';
import { governanceRoutes } from './governance.ts';
import { qualificationRoutes } from './qualification-routes.ts';
import { Webhooks } from './webhooks.ts';
import { Store } from './store.ts';
import { Context } from './context.ts';
import { loadConfig, type Config } from './config.ts';
import { Workers } from './workers.ts';
import { Migrations } from './migrations.ts';
import { identityRoutes } from './identity-routes.ts';
import { workspaceRoutes } from './workspaces.ts';
import { Conversations } from './conversation-routes.ts';
import { RunRoutes } from './run-routes.ts';
import { RunLifecycle } from './run-lifecycle.ts';
import { eventStreamRoutes } from './event-stream.ts';
import { Proposals } from './proposals.ts';
import { documentRoutes } from './document-routes.ts';
import { appRoutes } from './fixture.ts';
import { fixtureService } from './fixture-service.ts';
import { agentRoutes } from './agent-runs.ts';
import { searchRoutes } from './search.ts';
import { CommandGate } from './command-gate.ts';
import { retentionRoutes } from './retention-routes.ts';
import { auditReviewRoutes } from './audit-review.ts';
import { signedRecordRoutes } from './signed-record-routes.ts';
import { iqOqRoutes } from './iq-oq-routes.ts';
import { RetentionSweep } from './retention-sweep.ts';
import { PrivateChatSweep } from './private-chat-sweep.ts';
import { loadKeyRing } from '@pin/content-crypto/keys';
import { ContentCrypto } from '@pin/content-crypto';
import { contentKeyRoutes } from './content-keys.ts';
import { privacyRoutes } from './privacy-routes.ts';
import { Schedules } from './schedules.ts';
import { scheduleSettingsRoutes } from './schedule-settings.ts';
import { ScheduleWorker } from './schedule-worker.ts';
import { budgetRoutes } from './budget-routes.ts';
import { teamRoutes } from './teams.ts';
import { adminAreaRoutes } from './admin-area-routes.ts';
import { peopleDirectoryRoutes } from './people-directory.ts';
import { adminOverviewRoutes } from './admin-overview.ts';
import { adminActivityRoutes } from './admin-activity.ts';
import { groupRoutes } from './groups.ts';
import { sessionHandoffRoutes } from './session-handoff.ts';
import { emailAdminRoutes } from './email-admin.ts';
import { notificationRoutes } from './notification-routes.ts';
import { Notifier } from './notifier.ts';
import { EmailOutbox } from './email-outbox.ts';
import { loadAnchorConfig } from './anchor-config.ts';
import { TrailAnchors } from './trail-anchors.ts';
import { loadAdmissionTickets } from './admission-tickets.ts';
import { EgressGateway } from './egress-gateway.ts';
import { installWorkspaceHeader } from './workspace-header.ts';
import { mcpRoutes } from './mcp-routes.ts';
import { mcpSettingsRoutes } from './mcp-settings.ts';
import { trailAnchorRoutes } from './trail-anchor-routes.ts';
export async function createServer(
  options: { logStream?: Writable; telemetryExporter?: SpanExporter; config?: Config } = {},
) {
  const config = options.config ?? loadConfig();
  // Fails before any database work when the content KEK is missing or malformed.
  const keys = await loadKeyRing(config.env);
  const anchorConfig = await loadAnchorConfig(config.env);
  // Opt-in operational tracing; a non-allowlisted endpoint stops startup here.
  const telemetry = Telemetry.create(config.env, options.telemetryExporter);
  const store = new Store(config.databaseUrl, { poolMax: config.dbPoolMax, validation: config.recordValidation });
  telemetry?.instrumentPool(store.pool);
  await prepareSchema(store, config.devAutoMigrate);
  store.content = new ContentCrypto(store.pool, keys, { trail: store });
  await store.content.verify().catch(async e => {
    await store.pool.end();
    throw e;
  });
  const app = Fastify({
    logger: loggerOptions(options.logStream, config.logLevel),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: defaultBodyLimit,
    trustProxy: proxyTrust(config.trustProxy),
    genReqId: () => randomUUID(),
  });
  setRootLogger(app.log);
  requestLogging(app);
  telemetry?.instrumentHttp(app);
  app.decorate('config', config);
  const c = new Context(app, store, config);
  if (telemetry) c.workers = new Workers(app.log, (name, tick) => telemetry.traced(name, tick));
  await c.instance.register();
  app.log.info({ instance: c.instance.id }, 'instance lease registered');
  c.anchors = new TrailAnchors(c, anchorConfig);
  c.tickets = await loadAdmissionTickets(config.env);
  c.egress = EgressGateway.fromEnv(config.env, c.tickets);
  await c.auth.seed();
  const fixturePort = config.fixture.port;
  const fixtureApp = await fixtureService(store, fixturePort);
  const fixtureUrl = `http://127.0.0.1:${fixturePort}`;
  const fixture = new FixtureConnector({
    baseUrl: fixtureUrl,
    browserExecutablePath: config.fixture.browserExecutablePath,
    browserWsEndpoint: config.fixture.browserWsEndpoint,
  });
  c.fixture = { url: fixtureUrl, connector: fixture };
  await installTransport(app, config);
  installWorkspaceHeader(app, store);
  await installRateLimits(app, store.pool, config.rateLimits);
  app.get('/health', async () => {
    await store.pool.query('SELECT 1');
    return { status: 'ok', service: 'Pin', version: '0.1.0' };
  });
  const { runs, commands, retention, privateChats, notifier, outbox, webhooks, recover, recoverAll } =
    await registerRoutes(c, fixture);
  await serveWeb(app);
  c.telemetry = telemetry;
  app.addHook('onClose', async () => {
    app.log.info('stopping workers');
    await c.workers.stopAll();
    await c.instance.stop();
    // Local runs end interrupted; releasing the lease lets recovery take what is left at once, not after expiry.
    await runs.stopAll();
    await c.instance.release();
    await recoverAll(false).catch(e => logWorkerError(app.log, 'shutdown-recovery', e));
    await fixtureApp.close();
    store.content?.close();
    await store.pool.end();
    await telemetry?.shutdown();
  });
  return { app, c, runs, commands, recover, retention, privateChats, notifier, outbox, webhooks };
}

async function registerRoutes(c: Context, fixture: FixtureConnector) {
  idempotency(c);
  identityRoutes(c);
  workspaceRoutes(c);
  retentionRoutes(c);
  auditReviewRoutes(c);
  signedRecordRoutes(c);
  iqOqRoutes(c);
  await governanceRoutes(c);
  const qualification = await qualificationRoutes(c);
  privacyRoutes(c);
  const runs = new RunLifecycle(c);
  const commands = new CommandGate(c, fixture);
  // Work whose holding instance is gone: reservations and commands become uncertain, runs interrupted (invariants 6
  // and 11). Never a live replica's work; `unheld` (startup only) also takes work from before instance leases.
  const recover = async (unheld = true) => {
    await c.budget.markStrandedUncertain(unheld);
    await runs.recover(unheld);
    await commands.recoverStranded(unheld);
  };
  gatewayRoutes(c, runs);
  const webhooks = new Webhooks(c);
  webhooks.routes();
  await webhooks.recover();
  webhooks.start();
  budgetRoutes(c, runs);
  teamRoutes(c);
  adminAreaRoutes(c);
  peopleDirectoryRoutes(c);
  adminOverviewRoutes(c);
  adminActivityRoutes(c);
  groupRoutes(c);
  sessionHandoffRoutes(c);
  emailAdminRoutes(c);
  notificationRoutes(c);
  const notifier = new Notifier(c);
  const outbox = new EmailOutbox(c);
  await outbox.recover();
  // Tests drive ticks themselves; background timers would race them.
  if (c.config.workers.notifier) {
    notifier.start();
    outbox.start();
  }
  new Conversations(c).routes();
  contentKeyRoutes(c);
  new RunRoutes(c, runs).routes();
  agentRoutes(c, runs);
  mcpRoutes(c, runs);
  new Schedules(c).routes();
  scheduleSettingsRoutes(c);
  eventStreamRoutes(c);
  searchRoutes(c);
  mcpSettingsRoutes(c);
  await recover();
  const scheduler = new ScheduleWorker(c, runs);
  await scheduler.recover();
  if (c.config.workers.scheduler) scheduler.start();
  // The lease sweep: `recover` plus claimed schedule firings and qualification runs whose instance is gone.
  const recoverAll = async (unheld: boolean) => {
    await recover(unheld);
    await scheduler.recover(unheld);
    await qualification.recover(unheld);
  };
  c.instance.start(
    {
      tick: () => runs.observeStops(),
      sweep: () => recoverAll(false),
      lost: () => void runs.stopAll().catch(e => logWorkerError(c.app.log, 'instance-lost', e)),
    },
    c.app.log,
  );
  const proposals = new Proposals(c, commands);
  proposals.routes();
  documentRoutes(c, proposals);
  appRoutes(c, fixture);
  commands.start();
  const retention = new RetentionSweep(c);
  retention.start();
  // Also runs once now: private chats left open by a stopped server are erased on its first pass.
  const privateChats = new PrivateChatSweep(c);
  privateChats.start();
  trailAnchorRoutes(c, c.anchors);
  c.anchors.start();
  c.app.log.info({ workers: c.workers.names }, 'workers started');
  return { runs, commands, webhooks, retention, privateChats, scheduler, notifier, outbox, recover, recoverAll };
}

async function installTransport(app: FastifyInstance, config: Config) {
  await app.register(cors, {
    origin: config.corsOrigins ?? ['http://localhost:5173', 'tauri://localhost', 'http://tauri.localhost'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    // The browser session cookie crosses origins only to a listed client origin (the Vite dev server).
    credentials: true,
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Idempotency-Key',
      'X-Pin-CSRF',
      'X-Pin-Session',
      'X-Pin-Background',
      'X-Pin-Workspace',
    ],
  });
  await installSecurityHeaders(app, config.hsts);
  app.setErrorHandler((error: any, req, reply) => {
    const code = error.name === 'ZodError' ? 400 : (error.statusCode ?? 500);
    if (code >= 500) req.log.error({ err: error }, 'request failed');
    reply.status(code).send({
      error: code === 500 ? 'Operation failed; retained records may require inspection' : error.message,
      // A refusal the client acts on carries its own code (PIN_WORKSPACE_MISMATCH); others are PIN_<status>.
      code: error.pinCode ?? 'PIN_' + code,
      requestId: req.id,
      // A human session that ended by inactivity or age: the web client shows its lock screen.
      ...(error.sessionEnd && { sessionEnd: error.sessionEnd }),
    });
  });
}

async function serveWeb(app: FastifyInstance) {
  const web = resolve('apps/web/dist');
  try {
    await access(web);
    await app.register(staticFiles, { root: web, prefix: '/', index: ['index.html'], list: false });
  } catch {}
}

// The runtime never runs DDL: deploy/migrate.ts does. PIN_DEV_AUTO_MIGRATE=1 is for local development databases only.
async function prepareSchema(store: Store, autoMigrate: boolean) {
  const migrations = new Migrations(store.pool);
  try {
    if (autoMigrate) await migrations.apply();
    await migrations.verify();
  } catch (e) {
    await store.pool.end();
    throw e;
  }
}

if (/index\.(ts|js)$/.test(process.argv[1] ?? '')) {
  const config = loadConfig();
  const { app } = await createServer({ config });
  await app.listen({ host: config.host, port: config.port });
  app.log.info('Pin listening on configured private interface');
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
      void app.close().then(() => process.exit(0));
    });
}

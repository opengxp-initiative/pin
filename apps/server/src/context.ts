import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Store, requireValue, type RecordData, type Actor } from './store.ts';
import { Auth } from './auth.ts';
import { Budget } from './budget.ts';
import { Artifacts } from './artifacts.ts';
import { canOpenRun, openRun } from './access.ts';
import { TrailAnchors } from './trail-anchors.ts';
import type { Telemetry } from './telemetry.ts';
import { InstanceLease } from './instance-lease.ts';
import { ephemeralAdmissionTickets, type AdmissionTickets } from './admission-tickets.ts';
import type { EgressGateway } from './egress-gateway.ts';
import { EndpointNetwork } from './endpoint-network.ts';
import { Workers } from './workers.ts';
import type { Config } from './config.ts';
import type { FixtureConnector } from '@pin/runtime-pi';
export class Context {
  auth: Auth;
  budget: Budget;
  artifacts: Artifacts;
  /** Signed Trail anchors; disabled unless configured (createServer replaces it with the loaded configuration). */
  anchors: TrailAnchors;
  /** Set only when opt-in operational tracing is on. */
  telemetry?: Telemetry;
  /** This app instance's lease; in-flight runs, commands, reservations and firings record its id as their holder. */
  instance: InstanceLease;
  /** Signs one admission ticket per admitted model attempt (createServer loads the configured key). */
  tickets: AdmissionTickets = ephemeralAdmissionTickets();
  /** Set when model requests leave through the egress gateway, which then holds the provider credentials. */
  egress?: EgressGateway;
  /** Where model calls may connect (registration, dispatch); tests replace its resolver with fixed answers. */
  network = new EndpointNetwork();
  /** The synthetic fixture service (the demo's write destination): its base URL and the connector that calls it. */
  fixture!: { url: string; connector: FixtureConnector };
  /** Background workers; createServer replaces it with a traced runner when tracing is on. */
  workers: Workers;
  constructor(
    public app: FastifyInstance,
    public store: Store,
    /** Parsed once at startup (config.ts). Tests change a setting here, never in process.env. */
    public config: Config,
  ) {
    this.auth = new Auth(store, config);
    this.instance = new InstanceLease(store.pool, config.workers.instanceLeaseMs, config.workers.instanceTickMs);
    this.workers = new Workers(app.log);
    this.budget = new Budget(store, this.instance);
    this.artifacts = new Artifacts(config.artifactDir);
    this.anchors = new TrailAnchors(this);
  }
  body(req: FastifyRequest): RecordData {
    const body = req.body;
    requireValue(body && typeof body === 'object' && !Array.isArray(body), 'JSON object required');
    return body as RecordData;
  }
  params(req: FastifyRequest): RecordData {
    return req.params as RecordData;
  }
  async run(req: FastifyRequest, scope = 'runs:read', runId = this.params(req).id) {
    const actor = await this.auth.actor(req, scope);
    return { actor, run: await openRun(this.store, actor, runId) };
  }
  /**
   * The run's owner only. An assigned reviewer may read a run and decide its gates, but never author work on it
   * (sources, drafts, tool calls), or one person could write, approve and execute the same change.
   */
  async ownRun(req: FastifyRequest, scope: string) {
    const actor = await this.auth.actor(req, scope);
    const run = await this.store.get('run', this.params(req).id, actor);
    requireValue(run && run.workspace === actor.workspace, 'Run not found', 404);
    requireValue(run.actorId === actor.id, 'Only the run owner may change this run', 403);
    return { actor, run };
  }
  async proposal(req: FastifyRequest, scope: string) {
    const actor = await this.auth.actor(req, scope);
    const proposal = await this.store.get('proposal', this.params(req).id, actor);
    requireValue(proposal && proposal.workspace === actor.workspace, 'Proposal not found', 404);
    const run = (await this.store.get('run', proposal.runId, actor))!;
    requireValue(canOpenRun(actor, run), 'Proposal access denied', 403);
    return { actor, run, proposal };
  }
  async grant(actor: Actor, deviceId: string, grantId: string) {
    const device = await this.store.get('device', deviceId, actor);
    const grant = await this.store.get('grant', grantId, actor);
    requireValue(
      device && device.actorId === actor.id && device.workspace === actor.workspace,
      'Device does not belong to caller',
      403,
    );
    requireValue(!device.revoked, 'Device was unpaired', 403);
    requireValue(!actor.deviceId || actor.deviceId === deviceId, 'Wrong paired device', 403);
    requireValue(
      grant &&
        !grant.revoked &&
        grant.deviceId === deviceId &&
        grant.actorId === actor.id &&
        grant.expiresAt > Date.now(),
      'Grant expired or revoked',
      403,
    );
    return grant;
  }
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope, digest, type Scope } from '../apps/server/src/store.ts';
import { grantDelegation } from '../apps/server/src/schedule-delegation.ts';
import { revisionId } from '../apps/server/src/schedule-model.ts';

/**
 * Two workspaces of the demo tenant (`demo` and `beta`) and one person, `alice`, whose home is `demo`.
 * `alice` is added to `beta` through the admin API by beta's own administrator.
 */
export class Memberships {
  readonly betaPassword = randomBytes(12).toString('hex');
  betaScope!: Scope;
  adminA!: string;
  adminB!: string;

  private constructor(readonly service: TestService) {}

  static async start(service?: TestService) {
    const world = new Memberships(service ?? (await TestService.start()));
    await world.provision();
    return world;
  }

  get password() {
    return this.service.password;
  }

  call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    return this.service.request(method, path, token, body, headers);
  }

  /** Beta's administrator adds a person of the tenant to beta. */
  addToBeta(username: string, role = 'reviewer') {
    return this.call('POST', '/admin/members', this.adminB, {
      username,
      role,
      reason: 'Synthetic membership for tests',
      password: this.betaPassword,
    });
  }

  async switchTo(token: string, workspace: string) {
    return this.call('POST', '/auth/switch-workspace', token, { workspace });
  }

  /** A demo-tenant person written straight to the store, as tests elsewhere do (no API creates people yet). */
  async person(id: string, scope: Scope = demoScope, role = 'employee') {
    const user = this.service.c.auth.newHuman({ id, name: `Person ${id}`, role, password: this.password }, scope);
    await this.service.c.store.put('user', user, scope);
    return user;
  }

  credential(token: string) {
    return this.service.c.store.locate('credential', digest(token));
  }

  /** An approved, active schedule owned by `ownerId` in `scope`, with its delegation, written straight to the store. */
  async activeSchedule(ownerId: string, scope: Scope) {
    const c = this.service.c;
    const id = 'sched-' + randomBytes(4).toString('hex');
    const revision = {
      id: revisionId(id, 1),
      scheduleId: id,
      version: 1,
      workspace: scope.workspace,
      agentId: 'agent-x',
      agentVersion: 1,
      agentName: 'Synthetic agent',
      input: 'Synthetic weekly summary',
      timing: { kind: 'interval', intervalMinutes: 60 },
      timezone: 'UTC',
      catchUp: 'skip',
      requireTools: false,
      capUsdPerFiring: 0,
      startingDeadlineMinutes: 10,
      delegationDays: 7,
      reason: 'Synthetic schedule',
      proposedBy: ownerId,
      createdAt: new Date().toISOString(),
    };
    const head = {
      id,
      ownerId,
      workspace: scope.workspace,
      agentId: 'agent-x',
      consecutiveFailures: 0,
      status: 'active',
      latestVersion: 1,
      approvedVersion: 1,
      versions: { 1: { status: 'approved' } },
      nextFireAt: Date.now() + 3_600_000,
    };
    await c.store.transaction(async tx => {
      await c.store.put('schedule-revision', revision, scope, tx);
      await c.store.put('schedule', head, scope, tx);
      await grantDelegation(c, scope, head, revision, tx);
    });
    return id;
  }

  async events(workspace: string, type: string) {
    return (await this.service.c.store.events(workspace)).filter(e => e.type === type);
  }

  close() {
    return this.service.close();
  }

  private async provision() {
    this.adminA = await this.service.login('admin');
    await this.service.enableTestModel(this.adminA);
    const created = await this.call('POST', '/workspaces', this.adminA, {
      id: 'beta',
      name: 'Beta workspace',
      adminId: 'beta-admin',
      adminName: 'Beta Administrator',
      adminPassword: this.betaPassword,
      reason: 'Provision a second workspace for membership tests',
      password: this.password,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    this.betaScope = await this.service.c.store.requireScope('beta');
    this.adminB = await this.service.login('beta-admin', this.betaPassword);
    await this.service.enableTestModel(this.adminB, this.betaPassword);
    await this.person('alice');
    const added = await this.addToBeta('alice');
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
}

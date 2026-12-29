import { randomBytes } from 'node:crypto';
import { Checks, expect } from './checks.ts';
import type { PinClient } from './client.ts';
import type { Facts } from './iq.ts';

type People = { admin: string; requester: string; reviewer: string };

/** Everything the OQ checks share: the dedicated workspace, its synthetic people and their sessions. */
export interface Oq {
  client: PinClient;
  checks: Checks;
  facts: Facts;
  reason: string;
  workspace: string;
  users: People;
  passwords: People;
  tokens: People;
  testRoute: boolean;
  hostedRoute?: string;
  webhook?: { id: string };
  chatRunId?: string;
  canary: string;
}

export const meta = (id: string, title: string, requirements: string[]) => ({
  id,
  phase: 'OQ' as const,
  title,
  requirements,
});

export async function until<T>(read: () => Promise<T | undefined>, timeoutMs: number, stepMs = 250) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined || Date.now() > deadline) return value;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
}

const secret = () => randomBytes(24).toString('base64url');

/**
 * Creates the dedicated qualification workspace with random passwords held only in memory, signs the three
 * synthetic people in and checks that sign-in refuses a wrong password.
 */
export async function provision(
  client: PinClient,
  adminToken: string,
  adminPassword: string,
  checks: Checks,
  facts: Facts,
) {
  const reason = `Synthetic IQ/OQ run ${new Date().toISOString()}`;
  const passwords = { admin: secret(), requester: secret(), reviewer: secret() };
  let oq: Oq | undefined;
  await checks.run(
    meta('OQ-PROVISION', 'A dedicated qualification workspace is provisioned with reason and fresh authentication', [
      'FR-28',
      'M5-1',
    ]),
    async () => {
      const refused = await client.api('POST', '/admin/iq-oq/workspaces', adminToken, { passwords, reason });
      expect(
        refused.status >= 400 && refused.status < 500,
        `Provisioning without fresh authentication returned ${refused.status}`,
      );
      const created = await client.api('POST', '/admin/iq-oq/workspaces', adminToken, {
        passwords,
        reason,
        password: adminPassword,
      });
      expect(created.status === 200, `Provisioning returned ${created.status}: ${created.body?.error ?? ''}`);
      const { workspace, users } = created.body;
      oq = {
        client,
        checks,
        facts,
        reason,
        workspace,
        users,
        passwords,
        tokens: { admin: '', requester: '', reviewer: '' },
        testRoute: Boolean(facts.server?.testRouteEnabled),
        canary: `IQOQ Canary ${randomBytes(3).toString('hex')}`,
      };
      return {
        detail: `Workspace ${workspace} with synthetic users ${Object.values(users).join(', ')}`,
        observed: { workspace },
      };
    },
  );
  if (!oq) return undefined;
  await signIn(oq);
  return oq;
}

async function signIn(oq: Oq) {
  await oq.checks.run(
    meta('OQ-LOGIN', 'Password sign-in works and refuses a wrong password', ['INV-01', 'FR-03']),
    async () => {
      const wrong = await oq.client.api('POST', '/auth/login', undefined, {
        username: oq.users.requester,
        password: 'not-the-password-of-this-user',
      });
      expect(wrong.status === 401, `A wrong password returned ${wrong.status}`);
      for (const person of ['admin', 'requester', 'reviewer'] as const)
        oq.tokens[person] = await oq.client.login(oq.users[person], oq.passwords[person]);
      const me = await oq.client.api('GET', '/me', oq.tokens.requester);
      expect(me.body?.actor?.workspace === oq.workspace, 'The requester session is not in the qualification workspace');
      expect(me.body.actor.role === 'employee', `The requester has role ${me.body.actor.role}`);
      oq.hostedRoute = (me.body.modelRoutes ?? []).find((r: Facts) => r.location === 'hosted')?.route;
      return { detail: 'Three synthetic people signed in; a wrong password was refused (401)' };
    },
  );
}

/** Workspace configuration the later checks need, each change under a reason and fresh authentication. */
export async function configure(oq: Oq) {
  await oq.checks.run(
    meta('OQ-CHANGE-CONTROL', 'Administrative changes need a reason and fresh authentication and are recorded', [
      'M5-1',
      'INV-04',
    ]),
    async () => {
      const policy = (await oq.client.api('GET', '/policy', oq.tokens.admin)).body;
      const next = { ...policy, models: oq.testRoute ? [...new Set([...policy.models, 'test'])] : policy.models };
      const unconfirmed = await oq.client.api('PUT', '/policy', oq.tokens.admin, { ...next, reason: oq.reason });
      expect(
        unconfirmed.status >= 400 && unconfirmed.status < 500,
        `A policy change without re-authentication returned ${unconfirmed.status}`,
      );
      const byEmployee = await oq.client.api('PUT', '/policy', oq.tokens.requester, {
        ...next,
        reason: oq.reason,
        password: oq.passwords.requester,
      });
      expect(byEmployee.status === 403, `A policy change by an employee returned ${byEmployee.status}`);
      const saved = await admin(oq, 'PUT', '/policy', next);
      expect(saved.status === 200, `The policy change returned ${saved.status}: ${saved.body?.error ?? ''}`);
      const trail = (await oq.client.api('GET', '/trail', oq.tokens.admin)).body as Facts[];
      expect(
        trail.some(e => e.type === 'policy.updated' && e.data?.reason === oq.reason),
        'No policy.updated event with the reason',
      );
      const rules = {
        policy: {
          matrix: { ordinary: { hosted: 'warn', private: 'warn' }, controlled: { hosted: 'mask', private: 'warn' } },
          strictPrivate: false,
        },
        kindActions: {},
        terms: [{ term: oq.canary, category: 'project', action: 'block' }],
        patterns: [],
      };
      const screening = await admin(oq, 'PUT', '/privacy/screening', { rules });
      expect(
        screening.status === 200,
        `Saving screening rules returned ${screening.status}: ${screening.body?.error ?? ''}`,
      );
      const hook = await admin(oq, 'POST', '/webhooks', {
        destination: 'fixture',
        events: ['run.completed', 'gate.approved'],
      });
      expect(
        hook.status === 200 && String(hook.body.secret).startsWith('whsec_'),
        `Webhook creation returned ${hook.status}`,
      );
      oq.webhook = { id: hook.body.id };
      return {
        detail: `Unconfirmed change refused (${unconfirmed.status}), employee refused (403); policy, screening rules and a webhook saved with reason and password`,
      };
    },
  );
}

/** A change by the qualification administrator, with the run's reason and their password. */
export const admin = (oq: Oq, method: string, path: string, body: Facts) =>
  oq.client.api(method, path, oq.tokens.admin, { ...body, reason: oq.reason, password: oq.passwords.admin });

/** Deactivates the synthetic accounts; a session of a closed workspace is refused from then on. */
export async function close(oq: Oq, parentToken: string, parentPassword: string) {
  await oq.checks.run(
    meta('OQ-CLOSE', 'Closing the workspace revokes the synthetic accounts at once', ['M3-3', 'FR-02']),
    async () => {
      const closed = await oq.client.api('POST', `/admin/iq-oq/workspaces/${oq.workspace}/close`, parentToken, {
        reason: oq.reason,
        password: parentPassword,
      });
      expect(closed.status === 200, `Closing returned ${closed.status}: ${closed.body?.error ?? ''}`);
      const after = await oq.client.api('GET', '/me', oq.tokens.requester);
      expect(after.status === 401, `A session in the closed workspace returned ${after.status}`);
      const login = await oq.client.api('POST', '/auth/login', undefined, {
        username: oq.users.reviewer,
        password: oq.passwords.reviewer,
      });
      expect(login.status === 401, `Sign-in to the closed workspace returned ${login.status}`);
      return { detail: `Closed ${closed.body.closedAt}; existing session and new sign-in refused (401)` };
    },
  );
}

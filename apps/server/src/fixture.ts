import { z } from 'zod';
import { requireValue, demoScope, type Actor } from './store.ts';
import type { FixtureConnector } from '@pin/runtime-pi';
import { Context } from './context.ts';

export function appRoutes(c: Context, fixture: FixtureConnector) {
  new AppRoutes(c, fixture).routes();
}

/** The synthetic fixture service is one demo external system whose records live in the demo workspace. */
export function requireFixtureAccess(actor: Actor) {
  requireValue(
    actor.workspace === demoScope.workspace,
    'The synthetic fixture service is bound to the demo workspace',
    403,
  );
}

class AppRoutes {
  constructor(
    private c: Context,
    private fixture: FixtureConnector,
  ) {}

  routes() {
    const app = this.c.app;
    app.get('/api/v1/fixture/records', req => this.records(req));
    app.post('/api/v1/runs/:id/apps/lookup', req => this.lookup(req));
    app.post('/api/v1/runs/:id/apps/browser', req => this.browser(req));
  }

  private async records(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:read');
    const policy = await c.auth.policy(actor);
    requireValue(policy.tools.includes('apps.lookup'), 'Fixture lookup forbidden', 403);
    return c.store.list('fixture', actor);
  }

  private async lookup(req: any) {
    const c = this.c;
    const { actor, run } = await c.ownRun(req, 'runs:write');
    requireFixtureAccess(actor);
    const policy = await c.auth.authorize(actor, run, 'apps.lookup');
    requireValue(policy.destinations.includes('fixture'), 'Fixture destination forbidden', 403);
    const recordId = z
      .string()
      .regex(/^SYN-\d{3}$/)
      .parse(c.body(req).recordId);
    await c.store.event(actor, 'tool.attempt', { tool: 'apps.lookup', recordId }, run.id);
    const result = await this.fixture.lookup(recordId);
    await c.store.event(actor, 'tool.receipt', { tool: 'apps.lookup', result }, run.id);
    return result;
  }

  private async browser(req: any) {
    const c = this.c;
    const { actor, run } = await c.ownRun(req, 'runs:write');
    requireFixtureAccess(actor);
    const policy = await c.auth.authorize(actor, run, 'apps.browser');
    requireValue(policy.destinations.includes('fixture'), 'Fixture destination forbidden', 403);
    await c.store.event(actor, 'tool.attempt', { tool: 'apps.browser', destination: 'fixture/browser' }, run.id);
    try {
      const result = await this.fixture.browserRead();
      await c.store.event(actor, 'tool.receipt', { tool: 'apps.browser', result }, run.id);
      return result;
    } catch (e: any) {
      await c.store.event(actor, 'tool.failed', { tool: 'apps.browser', error: e.message }, run.id);
      throw e;
    }
  }
}

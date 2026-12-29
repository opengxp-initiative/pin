import { z } from 'zod';
import type { Context } from './context.ts';
import { adminReader, adminWriter } from './admin-guard.ts';
import type { Scope } from './store.ts';

/** MCP is off in every workspace until an administrator turns it on. */
export async function mcpEnabled(c: Context, scope: Scope) {
  return (await c.store.get('mcp-settings', 'mcp-settings', scope))?.enabled === true;
}

export function mcpSettingsRoutes(c: Context) {
  c.app.get('/api/v1/admin/mcp', async req => {
    const actor = await adminReader(c, req, 'integrations');
    const stored = await c.store.get('mcp-settings', 'mcp-settings', actor);
    return { enabled: stored?.enabled === true, changedAt: stored?.changedAt ?? null };
  });
  c.app.post('/api/v1/admin/mcp', async req => {
    const { actor, body } = await adminWriter(c, req, { enabled: z.boolean() }, 'integrations');
    const changedAt = new Date().toISOString();
    await c.store.transaction(async tx => {
      await c.store.put(
        'mcp-settings',
        { id: 'mcp-settings', enabled: body.enabled, changedBy: actor.id, changedAt },
        actor,
        tx,
      );
      await c.store.event(actor, body.enabled ? 'mcp.enabled' : 'mcp.disabled', { reason: body.reason }, undefined, tx);
    });
    return { enabled: body.enabled, changedAt };
  });
}

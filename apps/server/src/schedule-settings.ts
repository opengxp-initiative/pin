import type { Context } from './context.ts';
import { proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import type { Db, Scope } from './store.ts';
import { defaultSettings, settingsBody, type ScheduleSettings } from './schedule-model.ts';

/** Workspace limits for schedules, kept as one JSON record beside the policy. Admins change them with a Trail event. */
export async function scheduleSettings(c: Context, scope: Scope, tx?: Db): Promise<ScheduleSettings> {
  const stored = await c.store.get('schedule-settings', 'schedule-settings', scope, tx);
  return { ...defaultSettings, ...(stored && pick(stored)) };
}

const pick = ({ delegationMaxDays, minIntervalMinutes, requireIndependentApprovers, maxConsecutiveFailures }: any) => ({
  delegationMaxDays,
  minIntervalMinutes,
  requireIndependentApprovers,
  maxConsecutiveFailures,
});

export function scheduleSettingsRoutes(c: Context) {
  c.app.get('/api/v1/schedule-settings', async req => {
    const actor = await c.auth.actor(req, 'runs:read');
    return scheduleSettings(c, actor);
  });
  c.app.put('/api/v1/schedule-settings', async req => {
    const actor = await c.auth.actor(req, 'policy:write');
    const { reason, password, proof, ...settings } = settingsBody.parse(c.body(req));
    await c.auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.scheduleSettings());
    await c.store.transaction(async tx => {
      await c.store.put('schedule-settings', { id: 'schedule-settings', ...settings }, actor, tx);
      await c.store.event(actor, 'schedule-settings.updated', { ...settings, reason }, undefined, tx);
    });
    return settings;
  });
}

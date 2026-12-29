import { z } from 'zod';
import { Context } from './context.ts';
import { requireDomainAllowed, type EmailProvider } from './email-transport.ts';
import { categories } from './notification-rules.ts';
import { requireValue } from './store.ts';

const flags = z.object(Object.fromEntries(categories.map(({ id }) => [id, z.boolean().optional()]))).strict();
const settingsBody = z
  .object({
    emailAddress: z.string().trim().email().max(200).nullable().optional(),
    inApp: flags.optional(),
    email: flags.optional(),
  })
  .strict();

/** A person's own notifications and preferences. Everything here is keyed by the authenticated caller. */
export function notificationRoutes(c: Context) {
  const app = c.app;
  app.get('/api/v1/notifications', async req => {
    const actor = await c.auth.actor(req);
    const mine = (await c.store.list('notification', actor)).filter(n => n.recipientId === actor.id && n.inApp);
    mine.sort((a, b) => b.eventSeq - a.eventSeq || b.createdAt.localeCompare(a.createdAt));
    return {
      unread: mine.filter(n => !n.readAt).length,
      items: mine.slice(0, 50).map(({ id, category, title, section, createdAt, readAt }) => ({
        id,
        category,
        title,
        section,
        createdAt,
        readAt,
      })),
    };
  });
  app.post('/api/v1/notifications/read', async req => {
    const actor = await c.auth.actor(req);
    const { ids } = z
      .object({ ids: z.array(z.string().max(200)).max(200).optional() })
      .strict()
      .parse(c.body(req));
    const now = new Date().toISOString();
    let marked = 0;
    for (const n of await c.store.list('notification', actor)) {
      if (n.recipientId !== actor.id || n.readAt || (ids && !ids.includes(n.id))) continue;
      await c.store.put('notification', { ...n, readAt: now }, actor);
      marked++;
    }
    return { marked };
  });
  app.get('/api/v1/me/notification-settings', async req => settings(c, await c.auth.actor(req)));
  app.put('/api/v1/me/notification-settings', async req => {
    const actor = await c.auth.actor(req);
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    const body = settingsBody.parse(c.body(req));
    const previous = (await c.store.get('notification-prefs', `prefs:${actor.id}`, actor)) ?? {};
    const next = {
      id: `prefs:${actor.id}`,
      emailAddress: body.emailAddress === undefined ? (previous.emailAddress ?? null) : body.emailAddress,
      inApp: { ...previous.inApp, ...body.inApp },
      email: { ...previous.email, ...body.email },
    };
    const wantsEmail = Object.values(next.email).some(Boolean);
    requireValue(!wantsEmail || next.emailAddress, 'Add your email address to turn on email notifications');
    const provider = await c.store.get('email-provider', 'email:provider', actor);
    if (next.emailAddress && provider) requireDomainAllowed(provider as unknown as EmailProvider, next.emailAddress);
    await c.store.put('notification-prefs', next, actor);
    return settings(c, actor);
  });
}

async function settings(c: Context, actor: { id: string; workspace: string; tenant: string }) {
  const prefs = await c.store.get('notification-prefs', `prefs:${actor.id}`, actor);
  const provider = await c.store.get('email-provider', 'email:provider', actor);
  return {
    emailAvailable: Boolean(provider?.enabled),
    emailAddress: prefs?.emailAddress ?? null,
    categories: categories.map(({ id, label }) => ({
      id,
      label,
      inApp: prefs?.inApp?.[id] !== false,
      email: Boolean(prefs?.email?.[id]),
    })),
  };
}

import { Context } from './context.ts';
import { adminWriter } from './admin-guard.ts';
import { requireDomainAllowed, type EmailProvider } from './email-transport.ts';
import { id, requireValue } from './store.ts';

/**
 * Manual resend of an email whose outcome is unknown. The worker never resends these (the first copy may have
 * been delivered), so a person decides: reason, fresh authentication and a Trail event. The resend is a new
 * delivery with its own id; the uncertain one stays as it was, marked with what replaced it, and can be resent once.
 */
export function emailResendRoute(c: Context) {
  c.app.post('/api/v1/admin/email/deliveries/:id/resend', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'integrations');
    const previousId = c.params(req).id;
    return c.store.exclusive(async tx => {
      const previous = await c.store.get('email-outbox', previousId, actor, tx);
      requireValue(previous, 'Delivery not found', 404);
      requireValue(previous.status === 'uncertain', 'Only a delivery with an unknown outcome can be resent', 409);
      requireValue(!previous.resentAs, 'This delivery was already resent', 409);
      const provider = await c.store.get('email-provider', 'email:provider', actor, tx);
      requireValue(provider?.enabled, 'Email is not enabled for this workspace', 409);
      requireDomainAllowed(provider as unknown as EmailProvider, previous.to);
      const resend = {
        id: `m:${previous.notificationId}:r${id()}`,
        workspace: previous.workspace,
        notificationId: previous.notificationId,
        recipientId: previous.recipientId,
        category: previous.category,
        to: previous.to,
        subject: previous.subject,
        text: previous.text,
        attempts: 0,
        status: 'pending',
        nextAttempt: Date.now(),
        createdAt: new Date().toISOString(),
        resendOf: previous.id,
        resentBy: actor.id,
      };
      await c.store.put('email-outbox', resend, actor, tx);
      await c.store.put('email-outbox', { ...previous, resentAs: resend.id, resentBy: actor.id }, actor, tx);
      await c.store.event(
        actor,
        'email.resent',
        { previousDeliveryId: previous.id, deliveryId: resend.id, category: previous.category, reason: body.reason },
        undefined,
        tx,
      );
      return { id: resend.id, resendOf: previous.id, status: 'pending' };
    });
  });
}

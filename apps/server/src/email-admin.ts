import { z } from 'zod';
import { adminReader, adminWriter } from './admin-guard.ts';
import { Context } from './context.ts';
import {
  fingerprint,
  requireAllowedDestination,
  requireDomainAllowed,
  sendMail,
  sesHost,
  type EmailProvider,
} from './email-transport.ts';
import { renderEmail } from './email-render.ts';
import { emailResendRoute } from './email-resend.ts';
import { requireValue, type Actor } from './store.ts';

const secretName = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'Use the secret name, such as mail-smtp');
const address = z.string().trim().email().max(200);
const providerShape = {
  kind: z.enum(['smtp', 'ses']),
  host: z.string().trim().toLowerCase().max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  security: z.enum(['starttls', 'tls', 'none']).optional(),
  region: z.string().trim().max(30).optional(),
  username: z.string().trim().min(1).max(200),
  credentialRef: secretName,
  from: address,
  publicUrl: z.url({ protocol: /^https?$/ }).max(300),
  allowedRecipientDomains: z.array(z.string().trim().toLowerCase().max(253)).max(20).default([]),
};

/**
 * Administration of the workspace's email provider. The server stores the connection details and the name of a
 * secret (`PIN_CREDENTIAL_FILE_<NAME>`); the password itself is never stored, logged or returned. A test send must
 * succeed against the current settings before email can be enabled.
 */
export function emailAdminRoutes(c: Context) {
  const app = c.app;
  app.get('/api/v1/admin/email', async req => view(c, await adminReader(c, req, 'integrations')));
  app.put('/api/v1/admin/email', async req => {
    const { actor, body } = await adminWriter(c, req, providerShape, 'integrations');
    const config = normalize(body);
    requireAllowedDestination(config, c.config.smtpAllowedHosts);
    await c.store.transaction(async tx => {
      const previous = await c.store.get('email-provider', 'email:provider', actor, tx);
      const record = { id: 'email:provider', ...config, enabled: false, testedFingerprint: null, testedAt: null };
      await c.store.put('email-provider', record, actor, tx);
      await c.store.event(
        actor,
        'email.provider-configured',
        { ...config, wasEnabled: Boolean(previous?.enabled), reason: body.reason },
        undefined,
        tx,
      );
    });
    return view(c, actor);
  });
  app.post('/api/v1/admin/email/test', async req => {
    const { actor, body } = await adminWriter(c, req, { to: address }, 'integrations');
    const record = await c.store.get('email-provider', 'email:provider', actor);
    requireValue(record, 'Save the email provider settings first', 409);
    const config = record as unknown as EmailProvider;
    requireDomainAllowed(config, body.to);
    const mail = renderEmail('This is a test message from Pin', `${config.publicUrl}/#admin/email`, 'test');
    try {
      await sendMail(config, { to: body.to, ...mail }, c.config);
    } catch (error) {
      await c.store.event(actor, 'email.test-failed', { reason: body.reason }, undefined);
      throw Object.assign(new Error('The test message could not be sent: ' + (error as Error).message), {
        statusCode: 502,
      });
    }
    await c.store.transaction(async tx => {
      await c.store.put(
        'email-provider',
        { ...record, testedFingerprint: fingerprint(config), testedAt: new Date().toISOString() },
        actor,
        tx,
      );
      await c.store.event(actor, 'email.test-sent', { reason: body.reason }, undefined, tx);
    });
    return view(c, actor);
  });
  app.post('/api/v1/admin/email/enabled', async req => {
    const { actor, body } = await adminWriter(c, req, { enabled: z.boolean() }, 'integrations');
    await c.store.transaction(async tx => {
      const record = await c.store.get('email-provider', 'email:provider', actor, tx);
      requireValue(record, 'Save the email provider settings first', 409);
      requireValue(
        !body.enabled || record.testedFingerprint === fingerprint(record as unknown as EmailProvider),
        'Send a successful test message with the current settings before enabling email',
        409,
      );
      await c.store.put('email-provider', { ...record, enabled: body.enabled }, actor, tx);
      await c.store.event(
        actor,
        body.enabled ? 'email.enabled' : 'email.disabled',
        { reason: body.reason },
        undefined,
        tx,
      );
    });
    return view(c, actor);
  });
  app.get('/api/v1/admin/email/deliveries', async req => {
    const actor = await adminReader(c, req, 'integrations');
    const status = z
      .string()
      .max(20)
      .optional()
      .parse((req.query as { status?: string }).status);
    const rows = (await c.store.list('email-outbox', actor)).filter(r => !status || r.status === status);
    return rows
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 100)
      .map(({ id, category, status, attempts, error, createdAt, sentAt, to, resendOf, resentAs }) => ({
        id,
        resendOf: resendOf ?? null,
        resentAs: resentAs ?? null,
        category,
        status,
        attempts,
        error: error ?? null,
        createdAt,
        sentAt: sentAt ?? null,
        to,
      }));
  });
  emailResendRoute(c);
}

function normalize(body: z.infer<z.ZodObject<typeof providerShape>>): Omit<EmailProvider, never> {
  if (body.kind === 'ses') {
    requireValue(body.region, 'Enter the AWS region of your SES account');
    return { ...pick(body), host: sesHost(body.region), port: 587, security: 'starttls', region: body.region };
  }
  requireValue(body.host && body.port && body.security, 'SMTP needs a host, a port and a connection security');
  return { ...pick(body), host: body.host, port: body.port, security: body.security };
}

const pick = (body: z.infer<z.ZodObject<typeof providerShape>>) => ({
  kind: body.kind,
  username: body.username,
  credentialRef: body.credentialRef,
  from: body.from,
  publicUrl: body.publicUrl.replace(/\/+$/, ''),
  allowedRecipientDomains: body.allowedRecipientDomains,
});

// Everything an administrator needs and nothing secret: the password is only ever a name here.
async function view(c: Context, actor: Actor) {
  const record = await c.store.get('email-provider', 'email:provider', actor);
  const secretVariable = (ref: string) => `PIN_CREDENTIAL_FILE_${ref.toUpperCase().replaceAll('-', '_')}`;
  return {
    allowedHosts: c.config.smtpAllowedHosts,
    provider: record && {
      kind: record.kind,
      host: record.host,
      port: record.port,
      security: record.security,
      region: record.region ?? null,
      username: record.username,
      credentialRef: record.credentialRef,
      secretVariable: secretVariable(record.credentialRef),
      secretConfigured: Boolean(c.config.credentials.file(record.credentialRef)),
      from: record.from,
      publicUrl: record.publicUrl,
      allowedRecipientDomains: record.allowedRecipientDomains,
      enabled: record.enabled,
      tested: record.testedFingerprint === fingerprint(record as unknown as EmailProvider),
      testedAt: record.testedAt,
    },
  };
}

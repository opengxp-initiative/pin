import type { Config } from './config.ts';
import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { readCredential } from './credentials.ts';
import { requireValue } from './store.ts';

/** Provider settings an administrator edits. The password is never here: only the name of a server secret. */
export interface EmailProvider {
  kind: 'smtp' | 'ses';
  host: string; // for SES: derived from the region
  port: number;
  security: 'starttls' | 'tls' | 'none';
  region?: string;
  username: string;
  credentialRef: string;
  from: string;
  publicUrl: string;
  allowedRecipientDomains: string[];
}

/** Delivery policy: when the provider lists recipient domains, mail goes only to those. */
export function requireDomainAllowed(config: Pick<EmailProvider, 'allowedRecipientDomains'>, to: string) {
  const domain = to.split('@').at(-1)!.toLowerCase();
  const allowed = config.allowedRecipientDomains;
  requireValue(
    !allowed.length || allowed.includes(domain),
    'This recipient domain is not allowed by the provider settings',
    403,
  );
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const SES_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

/** SES is reached through its SMTP interface (no AWS SDK). The SES API can be added later behind the same send. */
export const sesHost = (region: string) => `email-smtp.${region}.amazonaws.com`;

/**
 * Invariant 12: mail leaves only for a named destination. SMTP hosts must be listed in PIN_SMTP_ALLOWED_HOSTS
 * (comma-separated hostnames, exact match); SES hosts follow from a validated region. A host that is not allowlisted
 * is refused even if it resolves; an IP literal needs its own entry. Unencrypted SMTP is only for a loopback relay.
 */
export function requireAllowedDestination(
  config: Pick<EmailProvider, 'kind' | 'host' | 'security' | 'region'>,
  allowedHosts: string[],
) {
  if (config.kind === 'ses') {
    requireValue(config.region && SES_REGION.test(config.region), 'Enter a valid AWS region such as eu-west-1');
    return;
  }
  const allowed = allowedHosts.map(host => host.toLowerCase());
  requireValue(allowed.includes(config.host.toLowerCase()), 'This SMTP host is not allowlisted on the server', 403);
  requireValue(
    config.security !== 'none' || LOOPBACK.has(config.host.toLowerCase()),
    'Unencrypted SMTP is only permitted to a loopback relay',
    403,
  );
}

/** Changing anything that decides where mail goes or how it authenticates invalidates the passed test send. */
export const fingerprint = (config: EmailProvider) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        config.kind,
        config.host,
        config.port,
        config.security,
        config.username,
        config.credentialRef,
        config.from,
      ]),
    )
    .digest('hex');

export interface Message {
  to: string;
  subject: string;
  text: string;
}

export async function sendMail(
  config: EmailProvider,
  message: Message,
  server: Pick<Config, 'smtpAllowedHosts' | 'credentials'>,
) {
  requireAllowedDestination(config, server.smtpAllowedHosts);
  const password = await readCredential(server.credentials, config.credentialRef, `smtp://${config.host}`);
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === 'tls',
    requireTLS: config.security === 'starttls',
    ignoreTLS: config.security === 'none',
    auth: { user: config.username, pass: password },
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail({ from: config.from, to: message.to, subject: message.subject, text: message.text });
  } catch (error) {
    throw new Error(safeError(error, [password]));
  } finally {
    transport.close();
  }
}

/** Failure text kept in the delivery log: one short line, never the secret. */
export function safeError(error: unknown, secretNames: string[] = []) {
  let text = String((error as Error)?.message ?? error).split('\n')[0];
  for (const name of secretNames) if (name) text = text.replaceAll(name, '[redacted]');
  return text.slice(0, 200);
}

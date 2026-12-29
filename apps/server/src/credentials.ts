import type { CredentialConfig } from './config.ts';
import { readFile } from 'node:fs/promises';
import { requireValue } from './store.ts';

/**
 * Hosts a secret may be sent to when the operator names none. The demo DeepSeek key is the one secret whose
 * destination is known in advance; a workspace administrator must not be able to point it elsewhere.
 */
const defaultHosts: Record<string, string[]> = { deepseek: ['api.deepseek.com'] };

/**
 * Resolves a `credentialRef` (a secret name) to the secret value held in a server-side file, for one destination.
 * `deepseek` keeps its established variable; other names use PIN_CREDENTIAL_FILE_<NAME>. Secret names are one
 * server-wide namespace that any workspace administrator can reference, so the operator binds a name to the hosts it
 * belongs to with PIN_CREDENTIAL_HOSTS_<NAME> (comma-separated). A name without a binding is sent nowhere, and a
 * binding refuses every other destination. The value is never stored, logged or returned.
 */
export async function readCredential(credentials: CredentialConfig, ref: string, destination: string) {
  const hosts = boundHosts(credentials, ref);
  requireValue(hosts, `Credential "${ref}" has no host binding; set ${hostsVariable(ref)}`, 503);
  requireValue(hosts.includes(hostOf(destination)), 'Credential is not bound to this destination', 403);
  const file = credentials.file(ref);
  requireValue(file, 'Model credential is not configured', 503);
  const secret = (await readFile(file, 'utf8')).trim();
  requireValue(secret.length > 10, 'Model credential is empty or invalid', 503);
  return secret;
}

/** `destination` is the URL the secret is about to be sent to (`smtp://host` for mail). Unbound names are refused. */
export function permittedHost(credentials: CredentialConfig, ref: string, destination: string) {
  return boundHosts(credentials, ref)?.includes(hostOf(destination)) ?? false;
}

/** The hosts a credential name is bound to, or undefined when the operator has bound none. */
export function boundHosts(credentials: CredentialConfig, ref: string): string[] | undefined {
  return credentials.hosts(ref) ?? defaultHosts[ref];
}

export const hostsVariable = (ref: string) => `PIN_CREDENTIAL_HOSTS_${ref.toUpperCase().replaceAll('-', '_')}`;

function hostOf(destination: string) {
  try {
    return new URL(destination).hostname.toLowerCase();
  } catch {
    return '';
  }
}

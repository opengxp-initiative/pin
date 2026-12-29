import { purposes } from '@pin/core';
import type { IdentityProvider, IdentityProviderRequest } from '@pin/sdk/types';
import type { AdminChange } from '../adminChange.ts';

export const providerPath = '/identity/providers';
export const providerLabels = { entra: 'Microsoft Entra ID', google: 'Google Workspace', oidc: 'OpenID Connect' };
export const providerRoles = ['admin', 'reviewer', 'privacy', 'legal', 'qa'];

export function providerChange(form: FormData, current?: IdentityProvider): AdminChange {
  const field = (name: string) => String(form.get(name) ?? '').trim();
  const list = (name: string) =>
    field(name)
      .split(/[,\s]+/)
      .filter(Boolean);
  const preset = field('preset');
  if (preset !== 'entra' && preset !== 'google' && preset !== 'oidc') throw Error('Choose a sign-in provider.');
  const id = current?.id ?? field('id');
  const credentialRef = field('credentialRef');
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(credentialRef)) throw Error('Enter the name of the server credential.');
  const groups = form.getAll('group').map(name => String(name).trim());
  const roles = form.getAll('role');
  if (
    new Set(groups).size !== groups.length ||
    groups.some((name, i) => !name || !providerRoles.includes(String(roles[i])))
  )
    throw Error('Each group needs a distinct name and a role.');
  const allowedDomains = list('domains');
  if (field('provisioning') === 'jit' && !allowedDomains.length && !(preset === 'google' && field('hd')))
    throw Error('Limit automatic provisioning to at least one email domain.');
  // Explicit field selection keeps stored metadata and credentials out of writes.
  const body: Omit<IdentityProviderRequest, 'reason' | 'proof' | 'password'> = {
    id,
    name: field('name'),
    preset,
    clientId: field('clientId'),
    credentialRef,
    authMethod: field('method') === 'private_key_jwt' ? 'private_key_jwt' : 'client_secret',
    enabled: form.has('enabled'),
    allowedDomains,
    provisioning: field('provisioning') === 'jit' ? 'jit' : 'invite',
    groupClaim: field('claim') || undefined,
    groupRoles: Object.fromEntries(groups.map((group, i) => [group, roles[i]])),
    ...(current ? { version: current.version } : {}),
    ...(preset === 'entra' ? { tenant: field('tenant'), allowedTenants: list('tenants') } : {}),
    ...(preset === 'google' && field('hd') ? { hd: field('hd') } : {}),
    ...(preset === 'oidc' ? { issuer: field('issuer') } : {}),
  };
  return {
    path: current ? providerPath + '/' + id : providerPath,
    method: current ? 'PUT' : 'POST',
    body,
    label: `${current ? 'Update' : 'Create'} ${body.name} (${id}) · ${body.enabled ? 'enabled' : 'disabled'}`,
    purpose: purposes.identityProvider(id),
    notice: 'Sign-in provider saved.',
  };
}

export function removeProvider({ id, name, version }: IdentityProvider): AdminChange {
  return {
    method: 'DELETE',
    path: providerPath + '/' + id,
    body: { version },
    label: `Remove ${name} (${id}) and disable sign-in through this provider?`,
    purpose: purposes.identityProvider(id),
    notice: 'Sign-in provider removed.',
  };
}

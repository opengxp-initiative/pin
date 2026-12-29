import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

/** One workspace as seen through its own credentials. Passwords differ: workspace B's admin chose its own. */
export type Side = {
  name: string;
  admin: string;
  employee: string;
  reviewer: string;
  adminPassword: string;
  reviewerPassword: string;
  reviewerId: string;
};

/** Creates one of every tenant-owned resource through public APIs only. `marker` is text no other workspace may ever see. */
export async function provision(service: TestService, side: Side, marker: string) {
  const call = (method: string, path: string, token: string, body?: unknown) =>
    service.request(method, path, token, body);
  const hook = (
    await call('POST', '/webhooks', side.admin, {
      destination: 'fixture',
      events: ['run.completed'],
      reason: 'Synthetic webhook',
      password: side.adminPassword,
    })
  ).body;
  const chat = (
    await call('POST', '/runs', side.employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: `${marker} chat`,
    })
  ).body;
  await untilTerminal(service, side.employee, chat.id);
  const run = (
    await call('POST', '/runs', side.employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: `${marker} controlled`,
    })
  ).body;
  assert.equal(run.status, 'completed', JSON.stringify(run));
  const source = (
    await call('POST', `/runs/${run.id}/sources`, side.employee, {
      name: `${marker}.txt`,
      text: `Purpose: ${marker}\nScope: synthetic`,
    })
  ).body;
  const analyzed = (await call('POST', `/runs/${run.id}/analyze`, side.employee, {})).body;
  const device = (await call('POST', '/devices', side.employee, { name: `${marker} laptop` })).body;
  const grant = (await call('POST', `/devices/${device.id}/grants`, device.token, { label: `${marker} folder` })).body;
  const deviceProposal = (
    await call('POST', `/runs/${run.id}/proposals`, side.employee, {
      kind: 'document',
      content: `${marker} draft`,
      destination: 'draft.md',
      deviceId: device.id,
      grantId: grant.id,
    })
  ).body;
  const decision = {
    decision: 'approve',
    digest: deviceProposal.digest,
    destination: deviceProposal.destination,
    reason: 'Reviewed synthetic draft',
    password: side.reviewerPassword,
    approvalMeaning: 'Reviewed exact content',
  };
  assert.equal((await call('POST', `/proposals/${deviceProposal.id}/decision`, side.reviewer, decision)).status, 200);
  const command = (await call('POST', `/proposals/${deviceProposal.id}/execute`, device.token, {})).body;
  const client = (
    await call('POST', '/api-keys', side.admin, {
      name: `${marker} client`,
      scopes: ['runs:read'],
      reason: 'Synthetic key',
      password: side.adminPassword,
    })
  ).body;
  const delegation = (
    await call('POST', '/delegations', side.employee, {
      clientId: client.actor.id,
      scopes: ['runs:read'],
      purpose: `${marker} purpose`,
    })
  ).body;
  const usecase = (
    await call('POST', '/usecases', side.admin, {
      name: `${marker} use case`,
      classification: 'controlled-assistance',
      rationale: 'Synthetic isolation check of a use case.',
      reviewers: [side.reviewerId],
      retentionDays: 3650,
      reason: 'Register synthetic use case',
      password: side.adminPassword,
    })
  ).body;
  const bundle = (await call('GET', `/runs/${run.id}/evidence`, side.employee)).body;
  assert.ok(bundle.manifestDigest, 'owner can export its own evidence');
  return {
    marker,
    conversationId: chat.conversationId as string,
    chatId: chat.id as string,
    runId: run.id as string,
    sourceId: source.id as string,
    proposalId: analyzed.proposal.id as string,
    deviceProposalId: deviceProposal.id as string,
    commandId: command.commandId as string,
    deviceId: device.id as string,
    deviceToken: device.token as string,
    grantId: grant.id as string,
    webhookId: hook.id as string,
    delegationId: delegation.id as string,
    delegationToken: delegation.token as string,
    usecaseId: usecase.id as string,
    bundle,
  };
}

export type Resources = Awaited<ReturnType<typeof provision>>;

/** Every identifier and marker of a workspace; none may appear in anything another workspace receives. */
export function secretsOf(resources: Resources) {
  const { bundle, deviceToken, delegationToken, ...rest } = resources;
  return [...Object.values(rest), deviceToken, delegationToken].filter(
    value => typeof value === 'string' && value.length > 3,
  );
}

export async function untilTerminal(service: TestService, token: string, runId: string) {
  for (let i = 0; i < 100; i++) {
    const run = (await service.request('GET', `/runs/${runId}`, token)).body.run;
    if (!['queued', 'running'].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Run did not finish');
}

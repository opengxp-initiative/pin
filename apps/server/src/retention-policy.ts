import { z } from 'zod';
import { requireValue, type Actor, type Db, type RecordData, type Scope, type Store } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';

/** Ordinary chats and agent run outputs: days. Admin bound is at most 730; nobody may keep casual content longer. */
export const maxChatDays = 730;
export const minDays = 7;
const bounds = z
  .object({ defaultDays: z.number().int().min(minDays), maxDays: z.number().int().max(maxChatDays) })
  .strict()
  .refine(v => v.defaultDays <= v.maxDays, 'The default cannot exceed the maximum');
const telemetry = z
  .object({ defaultDays: z.number().int().min(minDays), maxDays: z.number().int().max(90) })
  .strict()
  .refine(v => v.defaultDays <= v.maxDays, 'The default cannot exceed the maximum');

export const policyBody = z
  .object({
    version: z.number().int().min(0),
    chat: bounds,
    agentRun: bounds,
    telemetry,
    // Backups are rolled by operations; the value documents the promise and is capped at 35 days.
    backupDays: z.number().int().min(1).max(35),
    reason: z.string().min(3).max(2000),
    ...proofFields,
  })
  .strict();
export type RetentionPolicy = {
  id: 'retention-policy';
  version: number;
  chat: { defaultDays: number; maxDays: number };
  agentRun: { defaultDays: number; maxDays: number };
  telemetry: { defaultDays: number; maxDays: number };
  backupDays: number;
  updatedBy?: string;
  updatedAt?: string;
};

export const defaultRetention: RetentionPolicy = {
  id: 'retention-policy',
  version: 0,
  chat: { defaultDays: 90, maxDays: maxChatDays },
  agentRun: { defaultDays: 90, maxDays: maxChatDays },
  telemetry: { defaultDays: 30, maxDays: 90 },
  backupDays: 30,
};

const revisionId = (version: number) => `retention-policy:v${version}`;

/** The workspace's retention policy: its stored head, or the shipped defaults (version 0) until an admin saves one. */
export async function readRetentionPolicy(store: Store, scope: Scope, tx?: Db): Promise<RetentionPolicy> {
  return ((await store.get('retention-policy', 'retention-policy', scope, tx)) as RetentionPolicy) ?? defaultRetention;
}

export async function saveRetentionPolicy(
  store: Store,
  actor: Actor,
  body: z.infer<typeof policyBody>,
  tx: Db,
): Promise<RetentionPolicy> {
  const previous = await readRetentionPolicy(store, actor, tx);
  requireValue(body.version === previous.version, 'Retention policy changed; reload before editing', 409);
  const { chat, agentRun, telemetry, backupDays } = body;
  const policy: RetentionPolicy = {
    id: 'retention-policy',
    version: previous.version + 1,
    chat,
    agentRun,
    telemetry,
    backupDays,
    updatedBy: actor.id,
    updatedAt: new Date().toISOString(),
  };
  await store.put(
    'retention-policy-revision',
    { ...policy, id: revisionId(policy.version), reason: body.reason },
    actor,
    tx,
  );
  await store.put('retention-policy', policy, actor, tx);
  await store.event(actor, 'retention.policy-updated', { previous, policy, reason: body.reason }, undefined, tx);
  return policy;
}

/** The user's own preference can only shorten ordinary chats, so the effective period never exceeds the default. */
export const userPreferenceId = (userId: string) => `retention-pref:${userId}`;

export function effectiveChatDays(policy: RetentionPolicy, preference?: RecordData): number {
  const chosen = preference?.chatDays;
  return typeof chosen === 'number' ? Math.min(chosen, policy.chat.defaultDays) : policy.chat.defaultDays;
}

export const preferenceBody = z
  .object({ chatDays: z.number().int().min(minDays).max(maxChatDays).nullable() })
  .strict();

/** Options the dropdown may offer: the usual steps that do not exceed the workspace default, plus the default itself. */
export function chatOptions(policy: RetentionPolicy): number[] {
  const steps = [30, 60, 90, 180, 365].filter(days => days <= policy.chat.defaultDays);
  return [...new Set([...steps, policy.chat.defaultDays])].sort((a, b) => a - b);
}

export async function setUserPreference(
  store: Store,
  actor: Actor,
  chatDays: number | null,
  tx: Db,
): Promise<RecordData> {
  const policy = await readRetentionPolicy(store, actor, tx);
  requireValue(
    chatDays === null || chatDays <= policy.chat.defaultDays,
    `Retention can only be shortened: your organisation keeps chats at most ${policy.chat.defaultDays} days`,
    400,
  );
  const preference = { id: userPreferenceId(actor.id), actorId: actor.id, workspace: actor.workspace, chatDays };
  await store.put('retention-preference', preference, actor, tx);
  await store.event(actor, 'retention.preference-changed', { class: 'chat', chatDays }, undefined, tx);
  return preference;
}

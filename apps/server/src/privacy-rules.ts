import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { defaultRules, rulesProblems, modelKinds, type Rules } from '@pin/privacy';
import { requireValue, type Actor, type RecordData, type Scope, type Store } from './store.ts';
import { jsonDigest } from './manifest-digest.ts';

const action = z.enum(['allow', 'warn', 'mask', 'block']);
const cell = z.object({ hosted: action, private: action }).strict();
const kind = z.enum([
  'email',
  'phone',
  'iban',
  'card',
  'tax-id',
  'social-security',
  'birth-date',
  'address',
  'person',
  'organization',
  'subject-id',
  'batch',
]);

export const rulesSchema = z
  .object({
    chat: z
      .strictObject({
        detector: z.enum(['off', 'mac', 'company', 'remote']),
        serviceId: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,47}$/)
          .optional(),
        masking: z.enum(['user', 'required', 'policy']),
        threshold: z.number().min(0.1).max(0.99),
        categories: z
          .array(z.enum(modelKinds))
          .min(1)
          .max(modelKinds.length)
          .refine(a => new Set(a).size === a.length),
      })
      .refine(c => (c.detector === 'remote') === !!c.serviceId, 'Select a service only for a separate detector')
      .refine(c => c.detector === 'off' || c.masking === 'required', 'Model checks require automatic masking')
      .optional(),
    policy: z
      .object({
        matrix: z.object({ ordinary: cell, controlled: cell }).strict(),
        strictPrivate: z.boolean(),
      })
      .strict(),
    kindActions: z.partialRecord(kind, action).default({}),
    terms: z
      .array(
        z
          .object({
            term: z.string().trim().min(2).max(200),
            category: z.string().trim().min(1).max(60),
            action: z.enum(['warn', 'mask', 'block']),
          })
          .strict(),
      )
      .max(2000),
    patterns: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
            label: z.string().trim().min(1).max(80),
            kind: z.enum(['subject-id', 'batch']),
            pattern: z.string().min(1).max(200),
            action: z.enum(['warn', 'mask', 'block']).optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();

export interface StoredRules {
  version: number;
  rules: Rules;
  salt: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

const recordId = 'screening';

/** Per-workspace privacy rules: the glossary, policy matrix and custom patterns, versioned. */
export class PrivacyRules {
  constructor(private store: Store) {}

  async load(scope: Scope): Promise<StoredRules> {
    const record = await this.store.get('privacy-screening', recordId, scope);
    if (!record) return { version: 0, rules: defaultRules(), salt: 'unset', updatedAt: null, updatedBy: null };
    return {
      version: record.version,
      rules: { ...record.rules, version: record.version },
      salt: record.salt,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy,
    };
  }

  /** Validates and stores a new version and records a Trail event without any term text. */
  async save(actor: Actor, input: unknown, reason: string, expectedVersion?: number) {
    const parsed = rulesSchema.parse(input);
    const problems = rulesProblems({ ...defaultRules(), ...parsed });
    requireValue(problems.length === 0, problems.join('; '));
    const current = await this.load(actor);
    requireValue(expectedVersion === undefined || expectedVersion === current.version, 'Rules changed; reload', 409);
    const version = current.version + 1;
    const salt = current.salt === 'unset' ? randomBytes(16).toString('hex') : current.salt;
    // Older clients editing a glossary must not silently disable the configured detector.
    const rules: Rules = { ...parsed, version };
    if (!rules.chat && current.rules.chat) rules.chat = current.rules.chat;
    if (rules.chat?.serviceId !== current.rules.chat?.serviceId)
      requireValue(actor.role === 'admin', 'Only a workspace administrator can change the separate detector.', 403);
    const record: RecordData = {
      id: recordId,
      workspace: actor.workspace,
      version,
      rules,
      salt,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };
    await this.store.transaction(async tx => {
      await this.store.lockChain(actor.workspace, tx);
      const latest = await this.store.get('privacy-screening', recordId, actor, tx);
      requireValue((latest?.version ?? 0) === current.version, 'Rules changed; reload', 409);
      await this.store.put('privacy-screening', record, actor, tx);
      await this.store.event(
        actor,
        'privacy.rules-changed',
        changeSummary(rules, reason, current.version),
        undefined,
        tx,
      );
    });
    return { version, rules, salt, updatedAt: record.updatedAt, updatedBy: actor.id } as StoredRules;
  }
}

// Counts and a digest only: the Trail never carries glossary terms or pattern text.
function changeSummary(rules: Rules, reason: string, previousVersion: number) {
  const count = (a: string) => rules.terms.filter(t => t.action === a).length;
  return {
    version: rules.version,
    previousVersion,
    reason,
    policy: rules.policy,
    ...(rules.chat && { chat: rules.chat }),
    kindActions: rules.kindActions,
    terms: { warn: count('warn'), mask: count('mask'), block: count('block') },
    patterns: rules.patterns.length,
    rulesDigest: jsonDigest(rules),
  };
}

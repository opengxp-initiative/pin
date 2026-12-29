import { z } from 'zod';

/** Which pin_protect_record / retention trigger rule applies to a kind (deploy/migrations 0004, 0006, 0007, 0010). */
export type Protection = 'none' | 'immutable' | { immutableFields: string[] };
/** What pin_guard_record_delete (0008) does: the runtime role has no DELETE grant at all. */
export type Deletion = 'never' | 'guard-allows' | 'retention-expiry';
export type PersonalData = 'none' | 'pseudonymous' | 'personal' | 'content';

export interface RecordSpec {
  kind: string;
  /** Bumped only for a breaking change. Additive changes (new optional fields) stay in the same version. */
  version: number;
  purpose: string;
  schema: z.ZodType;
  /** The field or role that owns the record. Authority itself always comes from the server, never from this field. */
  owner: string;
  /** `workspace`: unique per (workspace, id). `global-id`: id is also unique across workspaces (bearer-secret digests, usernames). */
  scope: 'workspace' | 'global-id';
  protection: Protection;
  deletion: Deletion;
  /** Retention class: `chat`/`agent-run` are swept by policy, `controlled` is retained, `operational` has no expiry yet. */
  retention: 'chat-or-agent-run' | 'controlled' | 'operational';
  personalData: PersonalData;
  /** Fields sealed with the per-conversation key, only for ordinary (non-controlled) conversations. */
  encryptedFields: string[];
}

export type RecordSpecInput = Omit<RecordSpec, 'version' | 'protection' | 'deletion' | 'scope' | 'encryptedFields'> &
  Partial<Pick<RecordSpec, 'version' | 'protection' | 'deletion' | 'scope' | 'encryptedFields'>>;

/** Defaults are the deny-by-default posture: unprotected content records, never deletable, workspace-scoped. */
export const defineRecord = (spec: RecordSpecInput): RecordSpec => ({
  version: 1,
  protection: 'none',
  deletion: 'never',
  scope: 'workspace',
  encryptedFields: [],
  ...spec,
});

/** Loose on purpose: a field the writer adds later is not an error inside the same schema version. */
export const record = <S extends z.ZodRawShape>(shape: S) => z.looseObject({ id: z.string().min(1), ...shape });

export const text = z.string();
export const name = z.string().min(1);
export const iso = z.string().min(1);
export const epochMs = z.number().int();
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const strings = z.array(z.string());
export const flags = z.record(z.string(), z.boolean());
export const object = z.looseObject({});

/** Text of an ordinary conversation is sealed at rest; validation sees plaintext, and re-puts of raw reads see this. */
export const sealed = z.looseObject({ $sealed: z.literal('v1'), ct: z.string() });
export const chatText = z.union([z.string(), sealed]);

/** Revision statuses shared by agent, schedule and usecase heads. */
export const headStatus = z.enum(['proposed', 'approved', 'rejected', 'superseded', 'retired', 'withdrawn', 'revoked']);
export const versionEntry = z.looseObject({
  status: headStatus,
  supersededBy: z.number().int().optional(),
  decidedAt: iso.optional(),
  decidedBy: z.string().optional(),
  decisionReason: z.string().optional(),
});
export const versions = z.record(z.string(), versionEntry);

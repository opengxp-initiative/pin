import type { Policy } from '@pin/core';
import type { Db, RecordData, Scope, Store } from './store.ts';

/**
 * Policy rules a group sets for its members: which of the workspace's models, tools and presets they may use, and
 * whether their work must stay on company models. Rules only ever narrow the workspace policy.
 */
export type GroupRules = { models?: string[]; tools?: string[]; presets?: string[]; localOnly?: boolean };
const lists = ['models', 'tools', 'presets'] as const;

/**
 * The policy one person works under. Without rule groups it is the workspace policy. With them, each list is what
 * the workspace allows and at least one of their rule groups allows (a group without a list allows the workspace's),
 * and work stays on company models when the workspace or every rule group says so. Never more than the workspace.
 */
export function effectivePolicy(base: Policy, rules: GroupRules[]): Policy {
  if (!rules.length) return base;
  const narrowed = { ...base } as Policy & Record<(typeof lists)[number], string[]>;
  for (const field of lists) {
    const allowed = base[field] as string[];
    narrowed[field] = allowed.filter(value => rules.some(rule => (rule[field] ?? allowed).includes(value)));
  }
  narrowed.localOnly = base.localOnly || rules.every(rule => rule.localOnly === true);
  if (base.defaultModels)
    narrowed.defaultModels = Object.fromEntries(
      Object.entries(base.defaultModels).filter(([, route]) => narrowed.models.includes(route as string)),
    );
  return narrowed;
}

/** Rules of every live group in the workspace that lists `userId` and sets any rule. */
export async function groupRulesOf(store: Store, scope: Scope, userId: string, client: Db = store.pool) {
  const { rows } = await client.query(
    `SELECT data->'policy' AS policy FROM records
      WHERE kind='group' AND workspace=$1 AND tenant=$2 AND data->'members' @> $3::jsonb
        AND data ? 'policy' AND NOT data ? 'deletedAt'`,
    [scope.workspace, scope.tenant, JSON.stringify([userId])],
  );
  return rows.map(row => row.policy as GroupRules).filter(hasRules);
}

export const hasRules = (rules?: GroupRules | null) =>
  Boolean(rules && (lists.some(field => rules[field]) || rules.localOnly !== undefined));

/** A person (not the workspace itself or a service) whose groups may narrow the policy. */
export function isPerson(scope: Scope | RecordData): scope is RecordData {
  const who = scope as RecordData;
  return typeof who.id === 'string' && who.id !== 'service' && who.credentialKind !== 'api' && who.kind !== 'api';
}

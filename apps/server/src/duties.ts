import { requireValue, type RecordData } from './store.ts';

/** Duty roles are separate from admin and never read chats (invariant 9); an admin assigns them. */
export const dutyRoles = ['privacy', 'legal', 'qa'] as const;
export type Duty = (typeof dutyRoles)[number];

export const hasDuty = (actor: RecordData, duty: Duty) => Boolean(actor.roles?.includes(duty));

/** The caller must be a signed-in human holding one of the listed roles. Authority is read from the server's user record. */
export function requireHumanWith(actor: RecordData, allowed: ('admin' | Duty)[], message: string) {
  requireValue(actor.credentialKind === 'session', 'Human session required', 403);
  requireValue(
    allowed.some(role => (role === 'admin' ? actor.role === 'admin' : hasDuty(actor, role))),
    message,
    403,
  );
}

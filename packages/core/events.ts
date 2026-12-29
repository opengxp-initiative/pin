// The Trail event catalog: every event type, what it means, and where it is shown or reviewed.
import { eventCatalog, type EventSpec } from './lib/events.ts';

export { eventCatalog, type EventSpec, type ReviewSection } from './lib/events.ts';

export type EventType = keyof typeof eventCatalog;
/** A type the run engine emitted, recorded under its own name; the engine's set is open (`engineEvent`). */
export type EngineEvent = string & { readonly engineEvent: true };
export const engineEvent = (type: string) => type as EngineEvent;

const specs = eventCatalog as Record<string, EventSpec>;

/** The catalog's types whose spec passes `test`, in catalog order. */
export const eventTypesWhere = (test: (spec: EventSpec) => boolean) =>
  (Object.keys(eventCatalog) as EventType[]).filter(type => test(specs[type]!));

/** The plain label of a type; an unknown type (an engine event, an old record) reads as its name. */
export const eventLabel = (type: string) => specs[type]?.label ?? type;

/**
 * Why an event's data breaks its catalog entry, or [] when it does not. Today: a type marked `reason` carries a
 * non-empty `reason` text. Never includes field values.
 */
export function eventIssues(type: string, data: unknown): string[] {
  if (!specs[type]?.reason) return [];
  const reason = (data as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' && reason.trim() ? [] : ['reason: a non-empty reason is required'];
}

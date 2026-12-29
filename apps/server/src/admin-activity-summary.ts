import { eventLabel, eventTypesWhere } from '@pin/core/events';
/**
 * Administration events shown in the console's activity view. Only these types are queried, and a summary is built
 * from a short list of safe fields (ids, names of things, reasons, counts). Prompts, outputs and document text are
 * never selected, and sealed values are objects that the field picker below skips.
 */
export const activityTypes = eventTypesWhere(spec => spec.activity === true) as string[];

type Data = Record<string, unknown>;
const targetKeys = ['userId', 'teamId', 'holdId', 'reviewId', 'route', 'usecaseId', 'groupId', 'actorId', 'id'];

const text = (value: unknown, max = 80) =>
  typeof value === 'string' && value ? value.replace(/\s+/g, ' ').slice(0, max) : undefined;
const list = (value: unknown) =>
  Array.isArray(value) && value.every(v => typeof v === 'string') ? value.slice(0, 8).map(v => text(v, 30)) : undefined;

/** The thing the change was about: a person, team, route or record id, as written in the event. */
export function targetOf(data: Data): string | undefined {
  for (const key of targetKeys) if (text(data[key])) return text(data[key]);
  return undefined;
}

export const reasonOf = (data: Data) => text(data.reason ?? data.decisionReason, 500);

/** Short facts after the label: roles, areas, cap, count, name. Each is optional and type-checked. */
function details(data: Data): string[] {
  const parts: string[] = [];
  const name = text(data.name);
  if (name) parts.push(`“${name}”`);
  const roles = list(data.roles);
  if (roles) parts.push(`now: ${roles.join(', ') || 'none'}`);
  const areas = list(data.areas);
  if (areas) parts.push(`now: ${areas.join(', ') || 'none'}`);
  if (typeof data.capUsd === 'number') parts.push(`limit USD ${data.capUsd}`);
  if (typeof data.scope === 'string' && data.scope.length <= 20) parts.push(`${data.scope}`);
  if (typeof data.count === 'number') parts.push(`${data.count} people`);
  const action = text(data.action, 30);
  if (action) parts.push(action);
  return parts;
}

/** `targetName` replaces a person id with their name when the caller resolved one. */
export function summarise(type: string, data: Data, targetName?: string): string {
  const label = eventLabel(type);
  const target = targetName ?? targetOf(data);
  const rest = [...(target ? [target] : []), ...details(data)];
  return rest.length ? `${label}: ${rest.join(', ')}` : label;
}

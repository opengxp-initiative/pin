import type { AdminChange } from '../../adminChange';
import type { ModelRouteSummary } from '../../api';
import { modelLabel, presetLabel } from '../../models';
import { toolLabel } from '../labels';

export interface GroupRules {
  models?: string[];
  tools?: string[];
  presets?: string[];
  localOnly?: boolean;
}

export const hasRules = (rules?: GroupRules | null): rules is GroupRules =>
  Boolean(rules && (rules.models || rules.tools || rules.presets || rules.localOnly !== undefined));

const names = (ids: string[], label: (id: string) => string) => (ids.length ? ids.map(label).join(', ') : 'nothing');

/** Plain sentences for the rules a group sets, such as "Tools limited to: Read documents". */
export function rulesLines(rules: GroupRules | null | undefined, routes?: ModelRouteSummary[]) {
  if (!hasRules(rules)) return [];
  return [
    rules.models && `Models limited to: ${names(rules.models, id => modelLabel(id, routes))}`,
    rules.tools && `Tools limited to: ${names(rules.tools, toolLabel)}`,
    rules.presets && `Presets limited to: ${names(rules.presets, presetLabel)}`,
    rules.localOnly && 'Company models only',
  ].filter((line): line is string => Boolean(line));
}

export const rulesChange = (id: string, name: string, policy: GroupRules | null): AdminChange => ({
  method: 'PUT',
  path: `/admin/groups/${encodeURIComponent(id)}/policy`,
  label: policy ? `Save the model and tool rules of “${name}”` : `Remove the model and tool rules of “${name}”`,
  body: { policy },
  notice: 'Rules saved. Members have them from their next action.',
});

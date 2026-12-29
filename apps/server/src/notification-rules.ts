import type { EventType } from '@pin/core/events';
/**
 * Which Trail events notify whom. Notifications and emails carry fixed titles and a deep link, never model output,
 * source content, file names or user-authored text. The recipient is always resolved on the server.
 */
export const categories = [
  { id: 'approvals', label: 'Approvals waiting for you' },
  { id: 'decisions', label: 'Decisions on your drafts' },
  { id: 'uncertain', label: 'A write whose outcome is uncertain' },
  { id: 'schedules', label: 'Schedules paused, missed or out of date' },
  { id: 'budget', label: 'Budget at 80% and 100%' },
  { id: 'audit-review', label: 'An audit trail review is overdue' },
] as const;
export type Category = (typeof categories)[number]['id'];

export interface NotifiableEvent {
  seq: number;
  type: string;
  runId?: string | null;
  actorId: string;
  data: Record<string, any>;
}

export interface Notice {
  recipientId: string;
  category: Category;
  title: string;
  /** Section the deep link opens, such as `review`. */
  section: string;
}

/** What a rule may look up. Each answer is workspace-scoped by the caller. */
export interface RuleLookup {
  run(runId: string): Promise<{ actorId: string; reviewers?: string[] } | undefined>;
  admins(): Promise<string[]>;
  qaReviewers(): Promise<string[]>;
}

type Rule = (event: NotifiableEvent, lookup: RuleLookup) => Promise<Notice[]>;

const notice = (recipientId: string | undefined, category: Category, title: string, section: string): Notice[] =>
  recipientId ? [{ recipientId, category, title, section }] : [];

const rules: Partial<Record<EventType, Rule>> = {
  'proposal.created': async (event, lookup) => {
    const run = event.runId ? await lookup.run(event.runId) : undefined;
    return (run?.reviewers ?? [])
      .filter(id => id !== event.actorId)
      .flatMap(id => notice(id, 'approvals', 'A draft is waiting for your approval', 'review'));
  },
  'agent.proposed': (event, lookup) => agentApprovals(event, lookup),
  'agent.revision-proposed': (event, lookup) => agentApprovals(event, lookup),
  'gate.approved': (event, lookup) => draftDecided(event, lookup, 'approved'),
  'gate.rejected': (event, lookup) => draftDecided(event, lookup, 'rejected'),
  'agent.approved': async event => notice(event.data.proposedBy, 'decisions', 'Your agent was approved', 'agents'),
  'agent.rejected': async event => notice(event.data.proposedBy, 'decisions', 'Your agent was sent back', 'agents'),
  'command.uncertain': async (event, lookup) => {
    const run = event.runId ? await lookup.run(event.runId) : undefined;
    return notice(run?.actorId, 'uncertain', 'A write needs checking: its outcome is uncertain', 'apps');
  },
  'schedule.paused': event => scheduleNotice(event, 'A schedule was paused'),
  'schedule.missed': event => scheduleNotice(event, 'A scheduled run was missed'),
  'schedule.update-available': event => scheduleNotice(event, 'A schedule has an update waiting'),
  // Consumed defensively: only a bad outcome notifies, and a malformed payload notifies nobody.
  'schedule.fired': event =>
    ['failed', 'uncertain'].includes(String(event.data?.outcome ?? event.data?.status))
      ? scheduleNotice(event, 'A scheduled run did not complete')
      : Promise.resolve([]),
  'audit-review.overdue': async (_event, lookup) =>
    (await lookup.qaReviewers()).flatMap(id =>
      notice(id, 'audit-review', 'The audit trail review is overdue', 'admin/audit-review'),
    ),
  'budget.threshold': async (event, lookup) => {
    const { scope, subjectId, threshold } = event.data;
    const title = threshold >= 100 ? 'budget is used up' : `budget reached ${threshold}%`;
    if (scope === 'user') return notice(subjectId, 'budget', `Your AI ${title}`, 'chat');
    const label = scope === 'team' ? 'A team’s' : 'The workspace’s';
    return (await lookup.admins()).flatMap(id => notice(id, 'budget', `${label} AI ${title}`, 'admin/budgets'));
  },
};

async function agentApprovals(event: NotifiableEvent, lookup: RuleLookup): Promise<Notice[]> {
  const admins = await lookup.admins();
  return admins
    .filter(id => id !== event.actorId)
    .flatMap(id => notice(id, 'approvals', 'An agent is waiting for your approval', 'agents'));
}

async function draftDecided(event: NotifiableEvent, lookup: RuleLookup, outcome: string): Promise<Notice[]> {
  const run = event.runId ? await lookup.run(event.runId) : undefined;
  return notice(run?.actorId, 'decisions', `Your draft was ${outcome}`, 'review');
}

// A schedule event names its owner; the schedules module may call the field `ownerId` or `actorId`.
async function scheduleNotice(event: NotifiableEvent, title: string): Promise<Notice[]> {
  const owner = event.data?.ownerId ?? event.data?.actorId ?? event.actorId;
  return typeof owner === 'string' && owner !== 'service' ? notice(owner, 'schedules', title, 'agents') : [];
}

export const notifiableTypes = Object.keys(rules);

export async function noticesFor(event: NotifiableEvent, lookup: RuleLookup): Promise<Notice[]> {
  const rule = rules[event.type as EventType];
  if (!rule) return [];
  try {
    return await rule(event, lookup);
  } catch {
    return []; // a malformed event never stops the notifier
  }
}

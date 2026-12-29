import type { Demo } from './api.ts';

const agents = [
  {
    key: 'sop',
    approve: true,
    name: 'SOP reviewer',
    description: 'Checks a synthetic SOP for the sections every SOP needs and lists what is missing.',
    instructions: 'Read the retained synthetic SOP sources. List which standard sections are present or missing.',
    mode: 'documents',
    tools: ['documents.read'],
  },
  {
    key: 'deviation',
    approve: true,
    name: 'Deviation summariser',
    description: 'Summarises synthetic deviation notes into a short factual paragraph.',
    instructions: 'Summarise the synthetic deviation notes in three sentences. State only what the notes say.',
    mode: 'chat',
    tools: [],
  },
  {
    key: 'gap',
    approve: false,
    name: 'Training-gap checker',
    description: 'Compares a synthetic training record against the SOP it trains for.',
    instructions: 'Compare the synthetic training record with the SOP and list steps the record does not cover.',
    mode: 'documents',
    tools: ['documents.read'],
  },
] as const;

/** Employee proposes, reviewer approves; the last agent stays proposed so the approval queue has an item. */
export async function seedAgents(demo: Demo) {
  const ids: Record<string, string> = {};
  for (const agent of agents) {
    const { key, approve, ...content } = agent;
    const created = await demo.as(
      'employee',
      'POST',
      '/agents',
      demo.confirm({ ...content, tools: [...content.tools], model: 'test', memory: 'none' }),
    );
    ids[key] = created.id;
    if (approve)
      await demo.as(
        'reviewer',
        'POST',
        `/agents/${created.id}/decision`,
        demo.confirm({ decision: 'approve', expectedVersion: created.version ?? 1 }),
      );
  }
  return ids;
}

/** One active and one paused schedule, both pinned to approved agents that use the free test route. */
export async function seedSchedules(demo: Demo, agentIds: Record<string, string>) {
  const propose = (agentId: string, input: string, expression: string, timezone: string) =>
    demo.as(
      'employee',
      'POST',
      '/schedules',
      demo.confirm({
        agentId,
        agentVersion: 1,
        input,
        timing: { kind: 'cron', expression },
        timezone,
        capUsdPerFiring: 0,
        delegationDays: 30,
      }),
    );
  const weekly = await propose(
    agentIds.deviation,
    'Summarise the synthetic deviation notes logged this week.',
    '0 7 * * 1',
    'Europe/Berlin',
  );
  const daily = await propose(
    agentIds.sop,
    'Check the synthetic SOPs retained for this agent and list missing sections.',
    '30 6 * * 1-5',
    'Europe/Berlin',
  );
  for (const schedule of [weekly, daily])
    await demo.as(
      'reviewer',
      'POST',
      `/schedules/${schedule.id}/decision`,
      demo.confirm({ decision: 'approve', expectedVersion: schedule.version ?? 1 }),
    );
  await demo.as(
    'reviewer',
    'POST',
    `/schedules/${daily.id}/decision`,
    demo.confirm({ decision: 'pause', expectedVersion: daily.version ?? 1, reason: 'Paused for the demo' }),
  );
}

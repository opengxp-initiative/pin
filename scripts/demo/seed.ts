import type { Demo } from './api.ts';
import { seedAgents, seedSchedules } from './seed-agents.ts';
import { seedModelPolicy, seedPrivacyGlossary, seedRetention } from './seed-policy.ts';
import { seedUsecase } from './seed-usecase.ts';
import { seedTeamAndBudget, seedUsers } from './seed-people.ts';
import { seedChat, seedDocumentRuns, seedNotifications } from './seed-work.ts';

export const demoUsers = ['admin', 'employee', 'reviewer', 'pia', 'lena'];

/** Seeds a synthetic demo workspace. Refuses a workspace that already has demo agents; reset first for a clean slate. */
export async function seedDemo(demo: Demo, password: string, env: NodeJS.ProcessEnv = process.env) {
  const log = demo.log;
  const existing = await demo.as('admin', 'GET', '/agents');
  if (existing.length)
    throw new Error('This workspace already has agents. Run with --reset for a fresh demo workspace.');

  log('Users: pia (privacy) and lena (legal)');
  await seedUsers(demo, password);
  log('Team with a modest budget');
  await seedTeamAndBudget(demo);
  log('Approved model routes');
  const routes = await seedModelPolicy(demo, env);
  log('Retention policy and privacy glossary');
  await seedRetention(demo);
  await seedPrivacyGlossary(demo);
  log('Qualified use case: Annex 22 record, frozen test set, reviewed results');
  const usecaseId = await seedUsecase(demo);
  log('Agents and schedules');
  const agentIds = await seedAgents(demo);
  await seedSchedules(demo, agentIds);
  log('Chat, documents runs and proposals');
  await seedChat(demo);
  await seedDocumentRuns(demo, usecaseId);
  await seedNotifications(demo);
  return { routes, users: demoUsers };
}

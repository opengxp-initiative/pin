import { demoScope } from '../../apps/server/src/store.ts';
import type { Demo } from './api.ts';

const teamName = 'Quality Assurance (demo)';
/** A modest cap: the demo should never be able to spend meaningfully, even on a hosted route. */
const teamCapUsd = 1.5;

export const extraUsers = [
  { id: 'pia', name: 'Pia Demo (Privacy)', duty: 'privacy' },
  { id: 'lena', name: 'Lena Demo (Legal)', duty: 'legal' },
] as const;

/**
 * No API creates users, so the two duty users are written straight to the store, with a Trail entry saying so.
 * Their duty roles then go through the real, password-confirmed roles API.
 */
export async function seedUsers(demo: Demo, password: string) {
  const { store, auth } = demo.internals;
  const created: string[] = [];
  for (const user of extraUsers) {
    if (await store.get('user', user.id, demoScope)) continue;
    const human = auth.newHuman({ id: user.id, name: user.name, role: 'employee', password }, demoScope);
    await store.put('user', human, demoScope);
    created.push(user.id);
  }
  if (created.length)
    await store.event({ id: 'bootstrap', workspace: demoScope.workspace }, 'demo.users-seeded', {
      userIds: created,
      note: 'Synthetic demo users created by the demo seed script',
    });
  for (const user of extraUsers)
    await demo.as(
      'admin',
      'PUT',
      `/users/${user.id}/roles`,
      demo.confirm({ roles: [user.duty], reason: `Synthetic demo ${user.duty} duty` }),
    );
}

/** One team with a modest cap, the employee as its primary member. */
export async function seedTeamAndBudget(demo: Demo) {
  const team = await demo.as('admin', 'POST', '/admin/teams', demo.confirm({ name: teamName }));
  await demo.as(
    'admin',
    'PUT',
    '/admin/members/employee/teams',
    demo.confirm({ teamIds: [team.id], primaryTeamId: team.id }),
  );
  await demo.as('admin', 'PUT', `/admin/budgets/team/${team.id}`, demo.confirm({ capUsd: teamCapUsd }));
  return team.id as string;
}

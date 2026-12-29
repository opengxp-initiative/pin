import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { TestService } from './harness.ts';

// Invariant 11: admission never over-admits across layers, whatever the order of reserve, settle and uncertain.
// Amounts are multiples of 1/8 so floating-point sums are exact and the model can use plain arithmetic.
const price = { inputPricePerMillion: 1_000_000, outputPricePerMillion: 0 }; // one input token costs one USD
const actors = {
  employee: { id: 'employee', workspace: 'demo', tenant: 'demo-org' },
  reviewer: { id: 'reviewer', workspace: 'demo', tenant: 'demo-org' },
};
type Who = keyof typeof actors;
let service: TestService;
let admin: string;
let round = 0;
let sequence = 0;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service.close());

const setCap = async (scope: string, subject: string, capUsd: number | null) =>
  assert.equal(
    (
      await service.request('PUT', `/admin/budgets/${scope}/${subject}`, admin, {
        capUsd,
        reason: 'Synthetic property setup',
        password: service.password,
      })
    ).status,
    200,
  );
// Each run lives in its own budget period (a distinct year), so no run sees another's reservations.
const startRound = async (caps: { workspace: number; employee: number; reviewer: number }) => {
  const year = 2100 + ++round;
  service.c.budget.now = () => new Date(Date.UTC(year, 5, 10, 12));
  await setCap('workspace', 'demo', caps.workspace);
  await setCap('user', 'employee', caps.employee);
  await setCap('user', 'reviewer', caps.reviewer);
  return year;
};
const eighths = (min: number, max: number) => fc.integer({ min, max }).map(n => n / 8);
const caps = fc.record({ workspace: eighths(4, 40), employee: eighths(2, 24), reviewer: eighths(2, 24) });
const who = fc.constantFrom<Who>('employee', 'reviewer');

const admit = (actor: Who, estimateUsd: number) => {
  const attemptId = `prop-${++sequence}`;
  return service.c.budget
    .admit({ actor: actors[actor], runId: 'run-' + attemptId, attemptId, estimateUsd, credentialRef: 'acme' })
    .then(
      () => attemptId,
      (e: any) => {
        assert.equal(e.statusCode, 402, 'only the budget refuses these admissions');
        return undefined;
      },
    );
};

/** What the ledger holds against a subject: held and uncertain count in full, settled counts what was spent. */
async function spent(year: number, actor?: Who) {
  const rows = (
    await service.c.store.pool.query(
      `SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual ELSE amount END),0) AS total FROM reservations
       WHERE workspace='demo' AND created_at >= $1 AND ($2::text IS NULL OR actor_id=$2)`,
      [new Date(Date.UTC(year, 5, 1)), actor ?? null],
    )
  ).rows;
  return Number(rows[0].total);
}

type Op =
  | { op: 'reserve'; who: Who; estimate: number }
  | { op: 'settle'; target: number; share: number }
  | { op: 'uncertain'; target: number };
const ops = fc.array(
  fc.oneof(
    fc.record({ op: fc.constant('reserve' as const), who, estimate: eighths(1, 16) }),
    fc.record({ op: fc.constant('settle' as const), target: fc.nat(30), share: fc.integer({ min: 0, max: 8 }) }),
    fc.record({ op: fc.constant('uncertain' as const), target: fc.nat(30) }),
  ),
  { minLength: 1, maxLength: 24 },
);

// @req INV-11
test('property: sequential reserve, settle and uncertain match the ledger model and never exceed a cap', async () => {
  await fc.assert(
    fc.asyncProperty(caps, ops, async (cap, plan: Op[]) => {
      const year = await startRound(cap);
      const held: { id: string; who: Who; estimate: number; open: boolean }[] = [];
      const model = { workspace: 0, employee: 0, reviewer: 0 };
      for (const step of plan) {
        if (step.op === 'reserve') {
          const fits =
            model.workspace + step.estimate <= cap.workspace && model[step.who] + step.estimate <= cap[step.who];
          const id = await admit(step.who, step.estimate);
          assert.equal(id !== undefined, fits, `reserve ${step.estimate} for ${step.who}`);
          if (id) {
            held.push({ id, who: step.who, estimate: step.estimate, open: true });
            model.workspace += step.estimate;
            model[step.who] += step.estimate;
          }
          continue;
        }
        const open = held.filter(h => h.open);
        const target = open[step.target % (open.length || 1)];
        if (!target) continue;
        target.open = false;
        const actual = step.op === 'settle' ? (target.estimate * step.share) / 8 : target.estimate; // uncertain stays in full
        const result =
          step.op === 'settle'
            ? { id: target.id, outcome: 'completed', usage: { input: actual, output: 0 } }
            : { id: target.id, outcome: 'uncertain' };
        await service.c.budget.settle(result, actors[target.who], price);
        model.workspace -= target.estimate - actual;
        model[target.who] -= target.estimate - actual;
      }
      assert.equal(await spent(year), model.workspace);
      assert.ok(model.workspace <= cap.workspace);
      for (const name of ['employee', 'reviewer'] as const) {
        assert.equal(await spent(year, name), model[name]);
        assert.ok(model[name] <= cap[name], `${name} stays within its cap`);
      }
    }),
    { numRuns: 12 },
  );
});

// @req INV-11
test('property: concurrent admissions across layers never exceed any cap', async () => {
  await fc.assert(
    fc.asyncProperty(
      caps,
      fc.array(fc.record({ who, estimate: eighths(1, 16) }), { minLength: 2, maxLength: 10 }),
      async (cap, burst) => {
        const year = await startRound(cap);
        const results = await Promise.all(burst.map(b => admit(b.who, b.estimate)));
        const admitted = burst.filter((_, i) => results[i] !== undefined);
        assert.ok(admitted.reduce((sum, b) => sum + b.estimate, 0) <= cap.workspace);
        assert.ok((await spent(year)) <= cap.workspace);
        for (const name of ['employee', 'reviewer'] as const) assert.ok((await spent(year, name)) <= cap[name]);
      },
    ),
    { numRuns: 8 },
  );
});

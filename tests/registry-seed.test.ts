import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

const localEnv = {
  PIN_LOCAL_ENDPOINT: 'http://127.0.0.1:14000/v1',
  PIN_LOCAL_MODEL: 'seed-model',
  PIN_LOCAL_PROVENANCE: 'Synthetic seeded provenance statement',
};

async function withEnv<T>(values: Record<string, string>, work: () => Promise<T>) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await work();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
const local = async (service: TestService) =>
  (await service.c.store.list('model-revision', demoScope)).find(entry => entry.route === 'local');

// @req FR-17 M1-3
test('PIN_LOCAL_APPROVED=1 approves the environment route only on first seed and records it', async () => {
  await withEnv({ ...localEnv, PIN_LOCAL_APPROVED: '1' }, async () => {
    const service = await TestService.start();
    try {
      const head = await service.c.store.get('model', 'model:local', demoScope);
      assert.equal(head?.approvedVersion, 1);
      assert.equal(head?.versions[1].approvedBy, 'bootstrap-env');
      assert.equal((await local(service))?.modelId, 'seed-model');
      assert.equal((await local(service))?.provenance, 'Synthetic seeded provenance statement');
      const approved = (await service.c.store.events('demo')).find(
        event => event.type === 'model.approved' && (event.data as any).route === 'local',
      );
      assert.equal((approved?.data as any).approvedBy, 'bootstrap-env');
      assert.equal((await service.c.auth.route('local', demoScope)).location, 'company-private');
      await service.c.auth.seed();
      assert.equal(
        (await service.c.store.list('model-revision', demoScope)).filter(entry => entry.route === 'local').length,
        1,
      );
    } finally {
      await service.close();
    }
  });
});

// @req FR-17 M1-3
test('without PIN_LOCAL_APPROVED the environment route is only proposed and cannot dispatch', async () => {
  await withEnv(localEnv, async () => {
    const service = await TestService.start();
    try {
      const head = await service.c.store.get('model', 'model:local', demoScope);
      assert.equal(head?.approvedVersion, null);
      assert.equal(head?.versions[1].status, 'proposed');
      await assert.rejects(service.c.auth.route('local', demoScope), /not approved/);
      assert.ok((await service.c.auth.route('deepseek', demoScope)).inputPricePerMillion === 0.3);
    } finally {
      await service.close();
    }
  });
});

// @req FR-17 INV-12
test('an invalid environment endpoint is not registered', async () => {
  await withEnv(
    { ...localEnv, PIN_LOCAL_ENDPOINT: 'http://user:pw@127.0.0.1:1/v1', PIN_LOCAL_APPROVED: '1' },
    async () => {
      const service = await TestService.start();
      try {
        assert.equal(await service.c.store.get('model', 'model:local', demoScope), undefined);
      } finally {
        await service.close();
      }
    },
  );
});

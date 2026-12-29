import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { baseRoute, engine, recorder } from '@pin/runtime-pi/testing';

// An explicit local checkout opt-in keeps ordinary CI independent of private repository permissions.
const root = process.env.PIN_TEST_TAP_ROOT;
// @req M1-3 FR-37 INV-12
test(
  "Tap's real synthetic reference node accepts new and restored chats from both engines",
  { skip: !root },
  async t => {
    const load = (file: string) => import(pathToFileURL(resolve(root!, 'apps/node-proxy', file)).href);
    const { syntheticProfile } = await load('profile.ts');
    const { referenceServer } = await load('server.ts');
    const profile = await syntheticProfile();
    const id = profile.expectedConfiguredItemId;
    assert.match(id, /^sha256:[0-9a-f]{64}$/);
    const apiKey = randomBytes(32).toString('hex');
    const server: Server = await referenceServer(profile, resolve(root!, 'fixtures/synthetic-node'), apiKey, () => {});
    server.listen(0, '127.0.0.1');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const { maxTokens, contextWindowTokens } = profile.manifest.decoding;
    const endpoint = 'http://127.0.0.1:' + address.port + '/v1';
    const identity = await fetch(endpoint + '/tap/identity').then(r => r.json());
    assert.deepEqual(identity, { configuredItemId: id, synthetic: true, modelLoaded: false });
    for (const name of ['pi', 'pin'] as const) {
      let sessionEntries: string | undefined;
      for (const step of ['first', 'restored', 'mismatch', 'wrong-model']) {
        const wrong = 'sha256:' + '0'.repeat(64);
        const negative = step === 'mismatch' || step === 'wrong-model';
        const route = {
          ...baseRoute,
          route: 'tap-node',
          location: 'company-private' as const,
          endpoint,
          configuredItemId: negative ? wrong : id,
          modelId: step === 'wrong-model' ? wrong : id,
          maxOutputTokens: maxTokens,
          contextWindowTokens,
          maxInstructionTokens: 1024,
        };
        const hooks = recorder(maxTokens, route);
        const pending = engine(name, {}).run(
          {
            runId: 'probe-' + name + '-' + step,
            model: route.route,
            route,
            apiKey,
            sessionEntries,
            input: 'Synthetic ' + step,
            preset: 'general',
            signal: AbortSignal.timeout(10000),
          },
          hooks.callbacks,
        );
        if (negative) {
          await assert.rejects(pending, /Tap configured item/);
          assert(!hooks.events.some(e => e.type === 'text_delta'));
        } else {
          const result = await pending;
          assert.deepEqual(JSON.parse(result.output), { synthetic: true });
          sessionEntries = result.sessionEntries;
          assert.ok(sessionEntries);
          assert.equal(hooks.settlements[0].usage?.output, 18);
        }
        assert.equal(hooks.attempts.length, 1);
        assert.equal(hooks.settlements.length, 1);
        assert.equal(hooks.settlements[0].configuredItemId, id);
        assert.equal(hooks.settlements[0].identityIssue, negative ? 'mismatch' : undefined);
        assert.equal(hooks.settlements[0].outcome, negative ? 'uncertain' : 'completed');
      }
    }
  },
);

import { openAnchor, publicKeyFromPem } from '../../apps/server/src/trail-chain.ts';
import { expect } from './checks.ts';
import type { Facts } from './iq.ts';
import { admin, meta, until, type Oq } from './oq-setup.ts';

/** Anonymous, under-privileged and cross-workspace requests are refused. */
export async function authority(oq: Oq, parentToken: string) {
  await oq.checks.run(
    meta('OQ-AUTHORITY', 'Anonymous, under-privileged and cross-workspace requests are refused', ['INV-01', 'M0-1']),
    async () => {
      const anonymous = await oq.client.api('GET', '/conversations');
      expect(anonymous.status === 401, `An anonymous request returned ${anonymous.status}`);
      const employee = await oq.client.api('GET', '/admin/iq-oq/installation', oq.tokens.requester);
      expect(employee.status === 403, `An employee reading installation facts got ${employee.status}`);
      const reports = await oq.client.api('GET', '/admin/iq-oq/reports', oq.tokens.admin);
      expect(
        reports.status === 200 && Array.isArray(reports.body) && reports.body.length === 0,
        'The qualification administrator sees reports of another workspace',
      );
      if (oq.chatRunId) {
        const cross = await oq.client.api('GET', `/runs/${oq.chatRunId}`, parentToken);
        expect(
          [403, 404].includes(cross.status),
          `Another workspace's administrator reading a run got ${cross.status}`,
        );
      }
      const crossed = oq.chatRunId ? ', a run read from another workspace refused' : '';
      return { detail: `Anonymous 401, employee 403 on administration, reports scoped to their workspace${crossed}` };
    },
  );
}

/** The qualification workspace chain verifies, and an on-demand anchor verifies offline with the public key. */
export async function trail(oq: Oq) {
  await oq.checks.run(
    meta('OQ-TRAIL', 'The qualification Trail verifies and a new signed anchor verifies offline', [
      'INV-07',
      'M0-3',
      'FR-04',
    ]),
    async () => {
      const anchored = await admin(oq, 'POST', '/admin/trail/anchors', {});
      expect(anchored.status === 200, `On-demand anchoring returned ${anchored.status}: ${anchored.body?.error ?? ''}`);
      const opened = openAnchor(anchored.body, publicKeyFromPem(oq.facts.anchoring.publicKey));
      expect(
        !opened.problem && opened.statement!.workspace === oq.workspace,
        `Anchor rejected offline: ${opened.problem ?? 'wrong workspace'}`,
      );
      const verified = await oq.client.api('GET', '/admin/trail/verify', oq.tokens.admin);
      expect(verified.body?.valid === true, `Chain does not verify: ${(verified.body?.issues ?? []).join('; ')}`);
      return {
        detail: `${verified.body.events} events verified against ${verified.body.anchorsChecked} anchors; anchor at seq ${opened.statement!.seq} verified offline`,
        observed: { events: verified.body.events, head: verified.body.head?.hash ?? null },
      };
    },
  );
}

/** A blocked glossary term is refused before a hosted route is touched; the Trail keeps counts, never the text. */
export async function screening(oq: Oq) {
  const m = meta('OQ-PII', 'Screening blocks a listed term for a hosted route before anything is stored or sent', [
    'INV-14',
    'FR-11',
    'M1-7',
  ]);
  if (!oq.hostedRoute)
    return void oq.checks.notRun(m, 'No approved hosted route in the qualification workspace policy');
  const route = oq.hostedRoute;
  await oq.checks.run(m, async () => {
    // A documents run never dispatches at creation, so even a screening failure could not reach the paid provider.
    const blocked = await oq.client.api('POST', '/runs', oq.tokens.requester, {
      mode: 'documents',
      model: route,
      preset: 'completeness',
      input: `Synthetic note mentioning ${oq.canary} for the screening check`,
    });
    expect(blocked.status === 422, `A blocked term for a hosted route returned ${blocked.status}`);
    const events = (await oq.client.api('GET', '/trail', oq.tokens.requester)).body as Facts[];
    const screened = events.filter(e => e.type === 'privacy.screened' && e.data?.decision === 'block');
    expect(screened.length, 'No privacy.screened block event was recorded');
    expect(!JSON.stringify(events).includes(oq.canary), 'The Trail contains the matched text');
    return {
      detail: `Refused with 422 on route ${oq.hostedRoute}; privacy.screened recorded with counts only`,
      observed: { route },
    };
  });
}

/** Budget layers are administrator-only changes, and the OQ itself spent nothing. */
export async function budget(oq: Oq) {
  await oq.checks.run(
    meta('OQ-BUDGET', 'Budget caps are administrator changes and the OQ made no paid request', [
      'INV-11',
      'FR-12',
      'M5-1',
    ]),
    async () => {
      const path = `/admin/budgets/user/${oq.users.requester}`;
      const byEmployee = await oq.client.api('PUT', path, oq.tokens.requester, {
        capUsd: 0.01,
        reason: oq.reason,
        password: oq.passwords.requester,
      });
      expect(byEmployee.status === 403, `A cap change by an employee returned ${byEmployee.status}`);
      const set = await admin(oq, 'PUT', path, { capUsd: 0.01 });
      expect(set.status === 200, `Setting the cap returned ${set.status}: ${set.body?.error ?? ''}`);
      const mine = (await oq.client.api('GET', '/me/budget', oq.tokens.requester)).body;
      const layer = (mine?.layers ?? []).find((l: Facts) => l.scope === 'user');
      expect(layer?.capUsd === 0.01, 'The requester does not see the new cap');
      expect(layer.usedUsd === 0, `The qualification workspace shows paid use of USD ${layer.usedUsd}`);
      return {
        detail:
          'Employee change refused (403); cap set with reason and password; requester sees cap USD 0.01 and USD 0 used. Admission refusal at dispatch needs a paid route and is covered by the automated tests (INV-11), not re-run here.',
      };
    },
  );
}

/** A Standard Webhooks delivery reaches the receiver, which verified its signature. */
export async function webhook(oq: Oq) {
  const m = meta('OQ-WEBHOOK', 'Webhook deliveries are signed and verified by the receiver', ['FR-20', 'M4-5']);
  if (!oq.webhook) return void oq.checks.notRun(m, 'No webhook subscription was created');
  if (!oq.testRoute) return void oq.checks.notRun(m, 'No run or gate event to deliver without the test route');
  await oq.checks.run(m, async () => {
    const delivered = await until(
      async () => {
        const list = (await oq.client.api('GET', '/webhooks/deliveries', oq.tokens.admin)).body as Facts[];
        return list?.find(d => d.subscriptionId === oq.webhook!.id && d.status === 'delivered');
      },
      30_000,
      500,
    );
    expect(delivered, 'No delivery reached the receiver within 30 s');
    expect(delivered.receipt?.verified === true, 'The receiver did not verify the signature');
    return {
      detail: `Delivery ${delivered.id} verified by the receiver (Standard Webhooks signature)`,
      observed: { deliveryId: delivered.id },
    };
  });
}

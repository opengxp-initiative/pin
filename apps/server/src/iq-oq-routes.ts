import { inkReply } from './ink-reply.ts';
import { adminReader, adminWriter } from './admin-guard.ts';
import type { Context } from './context.ts';
import { sendHtml, zoneOf } from './evidence-render.ts';
import { installationFacts } from './iq-oq-installation.ts';
import { renderIqOqHtml, renderIqOqPdf } from './iq-oq-render.ts';
import { IqOqReports, reportSchema } from './iq-oq-reports.ts';
import { provisionShape, QualificationWorkspaces } from './iq-oq-workspace.ts';
import { sendPdf } from './pdf-render.ts';
import { namesOf } from './signed-record-routes.ts';
import type { RecordData } from './store.ts';

/**
 * Customer-run IQ/OQ (docs/qualification/iq-oq.md). Administrator session only; every write carries a reason and a
 * fresh authentication and is recorded in the Trail. Reads of installation facts never return secret values.
 */
export function iqOqRoutes(c: Context) {
  const app = c.app;
  const reports = new IqOqReports(c);
  const workspaces = new QualificationWorkspaces(c);

  app.get('/api/v1/admin/iq-oq/installation', async req => installationFacts(c, await adminReader(c, req, 'quality')));

  app.post('/api/v1/admin/iq-oq/workspaces', async req => {
    const { actor, body } = await adminWriter(c, req, provisionShape, 'quality');
    return c.store.exclusive(tx => workspaces.provision(actor, body.passwords, body.reason, tx));
  });
  // Full administrators of the parent workspace only: the one way to get a full administrator in there.
  app.post('/api/v1/admin/iq-oq/workspaces/:id/full-admin', async req => {
    const { actor, body } = await adminWriter(c, req, {});
    return c.store.exclusive(tx => workspaces.promote(actor, String(c.params(req).id), body.reason, tx));
  });
  app.post('/api/v1/admin/iq-oq/workspaces/:id/close', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'quality');
    return c.store.exclusive(tx => workspaces.close(actor, String(c.params(req).id), body.reason, tx));
  });

  app.post('/api/v1/admin/iq-oq/reports', async req => {
    const { actor, body, fresh } = await adminWriter(c, req, { report: reportSchema }, 'quality');
    return reports.record(actor, body.report, body.reason, fresh);
  });
  app.post('/api/v1/admin/iq-oq/reports/:id/attest', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'quality');
    return reports.attest(actor, String(c.params(req).id), body.reason);
  });
  app.get('/api/v1/admin/iq-oq/reports', async req => reports.list(await adminReader(c, req, 'quality')));
  app.get('/api/v1/admin/iq-oq/reports/:id', async (req, reply) => {
    const actor = await adminReader(c, req, 'quality');
    const bundle = await reports.bundle(actor, String(c.params(req).id));
    const query = req.query as RecordData;
    if (query?.format === 'ink') return inkReply(c, reply, 'iq-oq', bundle);
    if (!['html', 'pdf'].includes(query?.format)) return bundle;
    const name = (await namesOf(c, actor, [bundle.manifest.recordedBy])).get(bundle.manifest.recordedBy)!;
    const zone = zoneOf(query.tz);
    return query.format === 'pdf'
      ? sendPdf(reply, await renderIqOqPdf(bundle, name, zone))
      : sendHtml(reply, renderIqOqHtml(bundle, name, zone));
  });
}

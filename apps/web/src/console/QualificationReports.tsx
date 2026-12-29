import { useEffect, useState } from 'react';
import type { IqOqBundle, IqOqReportSummary } from '@pin/sdk/types';
import { AdminConfirm } from '../AdminConfirm';
import type { AdminChange } from '../adminChange';
import { ModalBackdrop } from '../modal';
import { message } from '../api';
import type { PageProps } from './pages';
import { reportPath, reportsPath, reportStatus } from './qualificationReport';

export function QualificationReports({ api, state }: PageProps) {
  const [reports, setReports] = useState<IqOqReportSummary[]>();
  const [selected, setSelected] = useState<IqOqReportSummary>();
  const [status, setStatus] = useState<ReturnType<typeof reportStatus>>();
  const [pending, setPending] = useState<AdminChange>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setStatus(undefined);
    async function read() {
      if (!selected?.id) {
        const list = await api.getAbortable<IqOqReportSummary[]>(reportsPath, signal);
        if (!signal.aborted) setReports(list);
        return;
      }
      const bundle = await api.getAbortable<IqOqBundle>(reportPath(selected.id), signal);
      if (!signal.aborted) setStatus(reportStatus(selected, bundle));
    }
    void read().catch(e => {
      if (!signal.aborted) setError(message(e));
    });
    return () => controller.abort();
  }, [api, selected, refresh]);

  function select(report?: IqOqReportSummary) {
    setStatus(undefined);
    setPending(undefined);
    setSelected(report);
    setRefresh(n => n + 1);
  }
  return (
    <section className="section admin-form" aria-label="Qualification reports">
      <div className="section-heading">
        <h3>Installation and operational qualification</h3>
        <button className="secondary" disabled={state.busy} onClick={() => select()}>
          Refresh
        </button>
      </div>
      <p>Inspect a recorded IQ/OQ result. Retrying witness signing keeps the original checks and verdict.</p>
      {error && (
        <p className="callout error" role="alert">
          {error}
        </p>
      )}
      {!reports && !error && <p role="status">Loading reports…</p>}
      {reports?.length === 0 && (
        <p>No reports recorded. Run the qualification client against this installation first.</p>
      )}
      <ul>
        {reports?.map(report => (
          <li key={report.id}>
            {report.recordedAt} · {report.verdict} · {report.recordedBy}{' '}
            <button
              type="button"
              className="secondary small"
              disabled={!report.id || state.busy}
              aria-expanded={selected === report}
              onClick={() => select(selected === report ? undefined : report)}
            >
              {selected === report ? 'Close' : 'Inspect'}
            </button>
            {selected === report && report.id && (
              <div>
                <p>
                  Report <code>{report.id}</code>
                </p>
                <p role="status">{status?.label ?? (error ? '' : 'Reading signature…')}</p>
                {status && (
                  <div className="button-row">
                    {['html', 'pdf', 'ink'].map(format => (
                      <button
                        type="button"
                        className="secondary small"
                        key={format}
                        disabled={state.busy}
                        onClick={() =>
                          void state.action(() =>
                            api.openRecord(
                              reportPath(report.id!) + '?format=' + format,
                              'pin-iq-oq-' + report.id + '.' + format,
                            ),
                          )
                        }
                      >
                        {format === 'ink' ? 'Download Ink' : format.toUpperCase()}
                      </button>
                    ))}
                    {status.retry && (
                      <button
                        className="primary small"
                        type="button"
                        disabled={state.busy}
                        onClick={() => setPending(status.retry)}
                      >
                        Retry signing
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {pending && (
        <ModalBackdrop className="provider-backdrop" onDismiss={state.busy ? undefined : () => setPending(undefined)}>
          <div className="provider-confirm" role="dialog" aria-modal="true" aria-label="Retry witness signing">
            <AdminConfirm
              api={api}
              state={state}
              change={pending}
              onCancel={() => setPending(undefined)}
              onDone={async () => select(selected)}
            />
          </div>
        </ModalBackdrop>
      )}
    </section>
  );
}

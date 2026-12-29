import { MaskedMarker } from './privacy/PrivacyNotice';
import { PageLead } from './layout';
import { useEffect, useState } from 'react';
import { message, type PinApi, type Run, type Proposal } from './api';
import { offerFiles } from './files';
import type { WorkspaceState } from './useWorkspace';
import { EvaluationReview } from './EvaluationReview';
import { Review } from './Review';
import { TrailEvents } from './TrailEvents';
import { visibleCount } from './trailRows';
import { Empty, Json, RunStatus, time } from './ui';
import { RunLimitRows } from './ModelLimits';
const TRAIL_PAGE = 500;
const TRAIL_PAGES = 4;
interface TrailEntry {
  seq: number;
  actorId: string;
  runId?: string;
  type: string;
  data: unknown;
  createdAt: string;
}
export function Trail({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [reviews, setReviews] = useState<{ runs: Run[]; proposals: Proposal[] }>();
  const [entries, setEntries] = useState<TrailEntry[]>([]);
  const [runId, setRunId] = useState(state.detail?.run.id || '');
  const [verification, setVerification] = useState<unknown>();
  // A verification result belongs to the run it was made for.
  useEffect(() => setVerification(undefined), [state.detail?.run.id]);
  useEffect(() => {
    if (['reviewer', 'admin'].includes(state.profile?.actor.role || ''))
      void api
        .get<{ runs: Run[]; proposals: Proposal[] }>('/reviews')
        .then(setReviews)
        .catch(error => state.setError(message(error)));
  }, [api, state.profile?.actor.role]);
  const [more, setMore] = useState(false);
  // Pages forward by seq; stops after a few full pages so the view stays bounded.
  async function loadTrail(from: TrailEntry[]) {
    let all = from;
    let full = false;
    for (let page = 0; page < TRAIL_PAGES; page++) {
      const next = await api.get<TrailEntry[]>(`/trail?after=${all.at(-1)?.seq ?? 0}&limit=${TRAIL_PAGE}`);
      all = [...all, ...next];
      full = next.length === TRAIL_PAGE;
      if (!full) break;
    }
    setEntries(all);
    setMore(full);
  }
  useEffect(() => {
    void loadTrail([]).catch(error => state.setError(message(error)));
  }, [api]);
  async function loadRun(event: React.FormEvent) {
    event.preventDefault();
    await state.action(() => state.refreshDetail(runId), 'Run record loaded.');
  }
  async function exportEvidence() {
    await state.action(async () => {
      const result = await api.get(`/runs/${state.detail!.run.id}/evidence`);
      const name = `pin-evidence-${state.detail!.run.id}.json`;
      return offerFiles([{ name, content: JSON.stringify(result, null, 2) }]);
    }, 'Evidence bundle exported with permitted content and integrity metadata.');
  }
  async function verify(file: File | undefined) {
    if (!file) return;
    await state.action(async () => {
      const bundle = JSON.parse(await file.text());
      setVerification(await api.post('/evidence/verify', { bundle }));
    }, 'Evidence verification completed. Inspect its findings below.');
  }
  const detail = state.detail;
  return (
    <section>
      <PageLead
        actions={
          <button
            className="secondary"
            disabled={state.busy}
            onClick={() => void state.action(() => loadTrail(entries), 'Trail refreshed.')}
          >
            Refresh trail
          </button>
        }
      >
        Inspect configuration, sources, actions and outcomes. Export the evidence for independent review.
      </PageLead>
      {reviews && (
        <section className="section">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Assigned controlled review</span>
              <h3>Review inbox</h3>
            </div>
            <span className="caption">{reviews.runs.length} assigned runs</span>
          </div>
          {reviews.runs.length ? (
            reviews.runs.map(run => (
              <div className="file-row" key={run.id}>
                <span>
                  <strong>{run.input.slice(0, 110)}</strong>
                  <small>
                    {run.mode} · {time(run.createdAt)} ·{' '}
                    {
                      reviews.proposals.filter(proposal => proposal.runId === run.id && proposal.status === 'pending')
                        .length
                    }{' '}
                    pending proposals
                  </small>
                </span>
                <button
                  className="secondary small"
                  onClick={() => {
                    setRunId(run.id);
                    void state.action(() => state.refreshDetail(run.id), 'Assigned controlled review opened.');
                  }}
                >
                  Open review
                </button>
              </div>
            ))
          ) : (
            <p className="caption">No controlled runs are currently assigned to you.</p>
          )}
        </section>
      )}
      <form className="run-lookup" onSubmit={loadRun}>
        <label>
          Run ID
          <input value={runId} onChange={e => setRunId(e.target.value)} placeholder="Select a chat or paste a run ID" />
        </label>
        <button className="primary" disabled={state.busy || !runId.trim()}>
          Inspect run
        </button>
      </form>
      {detail && (
        <section className="section">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Selected run</span>
              <h3 className="mono">{detail.run.id}</h3>
            </div>
            <RunStatus run={detail.run} />
          </div>
          <dl className="binding">
            <div>
              <dt>Mode / model</dt>
              <dd>
                {detail.run.mode} / {detail.run.model}
              </dd>
            </div>
            <RunLimitRows manifest={(detail.run as unknown as { configManifest?: object }).configManifest} />
            {detail.run.privacy && (
              <div>
                <dt>Privacy screening</dt>
                <dd>
                  {detail.run.privacy.masked && <MaskedMarker masked />} {detail.run.privacy.decision},{' '}
                  {Object.entries(detail.run.privacy.counts)
                    .map(([k, n]) => `${n} ${k}`)
                    .join(', ')}
                </dd>
              </div>
            )}
            <div>
              <dt>Created</dt>
              <dd>{time(detail.run.createdAt)}</dd>
            </div>
            <div>
              <dt>Sources / proposals</dt>
              <dd>
                {detail.sources.length} / {detail.proposals.length}
              </dd>
            </div>
            <div>
              <dt>Session mapping</dt>
              <dd>{detail.run.piSessionId || 'Not available'}</dd>
            </div>
          </dl>
          <details>
            <summary>Resolved policy and configuration</summary>
            <Json
              value={{
                policy: detail.run.config,
                modelRoute: (detail.run as unknown as { modelConfig?: unknown }).modelConfig,
              }}
            />
          </details>
          <details>
            <summary>Source revisions and proposal bindings</summary>
            <Json value={{ sources: detail.sources, proposals: detail.proposals }} />
          </details>
          <div className="button-row">
            <button className="primary" disabled={state.busy} onClick={() => void exportEvidence()}>
              Export evidence bundle
            </button>
            {state.profile?.inkExport && (
              <button
                className="secondary"
                disabled={state.busy}
                onClick={() =>
                  void state.action(
                    () =>
                      api.openRecord(
                        '/runs/' + detail.run.id + '/evidence?format=ink',
                        'pin-evidence-' + detail.run.id + '.ink',
                      ),
                    'Ink export downloaded without an independent timestamp.',
                  )
                }
              >
                Export Ink
              </button>
            )}
            <button
              className="secondary"
              disabled={state.busy}
              onClick={() =>
                void state.action(
                  () =>
                    api.openRecord(`/runs/${detail.run.id}/evidence?format=html`, `pin-evidence-${detail.run.id}.html`),
                  'Signed evidence record opened. Print it to PDF from the browser.',
                )
              }
            >
              View signed record
            </button>
            <button
              className="secondary"
              disabled={state.busy}
              onClick={() =>
                void state.action(
                  () =>
                    api.openRecord(`/runs/${detail.run.id}/evidence?format=pdf`, `pin-evidence-${detail.run.id}.pdf`),
                  'Signed evidence PDF opened.',
                )
              }
            >
              Signed record (PDF)
            </button>
            <button
              className="secondary"
              disabled={state.busy}
              onClick={() =>
                void state.action(async () => {
                  // Always the run on screen as it is now, never an earlier export.
                  const value = await api.get(`/runs/${detail.run.id}/evidence`);
                  setVerification(await api.post('/evidence/verify', { bundle: value }));
                }, 'Current evidence verification completed.')
              }
            >
              Verify current evidence
            </button>
          </div>
          {detail.proposals.map(proposal => (
            <Review key={proposal.id} proposal={proposal} api={api} state={state} />
          ))}
          <TrailEvents events={detail.events} />
        </section>
      )}
      {detail && <EvaluationReview api={api} state={state} />}
      <section className="section">
        <div className="section-heading">
          <h3>Verify an exported bundle</h3>
          <label className="upload-button secondary">
            Choose evidence JSON
            <input
              type="file"
              accept=".json"
              disabled={state.busy}
              onChange={event => {
                void verify(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </label>
        </div>
        <p className="caption">
          Verification checks altered or missing retained content and reported gaps. It does not establish whether a
          model’s claims are true.
        </p>
        {verification != null && <Json value={verification} />}
      </section>
      <section className="section">
        <div className="section-heading">
          <h3>Workspace trail</h3>
          <span className="caption">
            {visibleCount(entries)} records{more ? ' (more available)' : ''}
          </span>
        </div>
        {entries.length ? (
          <TrailEvents
            events={[...entries].reverse()}
            details={entry => (
              <dl className="binding">
                <div>
                  <dt>Actor</dt>
                  <dd>{entry.actorId}</dd>
                </div>
                <div>
                  <dt>Run</dt>
                  <dd>{entry.runId || 'Workspace action'}</dd>
                </div>
              </dl>
            )}
          />
        ) : (
          <Empty icon="trail" title="A clear record starts here">
            Recorded workspace activity will appear as you work.
          </Empty>
        )}
      </section>
    </section>
  );
}

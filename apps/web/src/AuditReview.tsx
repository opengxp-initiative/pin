import { useEffect, useState } from 'react';
import { confirmHint } from './console/needs';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { time } from './ui';
import { FindingsEditor, SummaryView, type Finding, type TrailSummary } from './AuditReviewSummary';
import { AuditReviewSettings, type ReviewSettings } from './AuditReviewSettings';

interface Listed {
  conclusion?: string;
  id: string;
  from: string;
  to: string;
  signedBy: string;
  signedAt: string;
  findings: number;
  attentionFlags: number;
  chainVerified?: boolean;
}
interface Overview {
  settings: ReviewSettings;
  status: { lastReviewedTo: string | null; dueAt: string | null; overdue: boolean };
  reviews: Listed[];
}
const DAY = 86_400_000;
const midnight = (ms: number) => new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);
const instant = (date: string) => `${date}T00:00:00.000Z`;

/** Periodic audit-trail review (Annex 11 section 9). The QA role reviews and signs; administrators read. */
export function AuditReview({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const canReview = !!state.profile?.actor.roles?.includes('qa');
  const [overview, setOverview] = useState<Overview>();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(midnight(Date.now()));
  const [shown, setShown] = useState<{ summary: TrailSummary; summaryDigest: string }>();
  const [findings, setFindings] = useState<Finding[]>([]);
  const [conclusion, setConclusion] = useState('');
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function refresh() {
    try {
      const next = await api.get<Overview>('/audit-reviews');
      setOverview(next);
      setFrom(
        current =>
          current ||
          midnight(
            Date.parse(
              next.status.lastReviewedTo ?? new Date(Date.now() - next.settings.frequencyDays * DAY).toISOString(),
            ),
          ),
      );
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => {
    void refresh();
  }, [api]);
  const load = (event: React.FormEvent) => {
    event.preventDefault();
    setShown(undefined);
    return state.action(async () => {
      setShown(await api.get(`/audit-reviews/summary?from=${instant(from)}&to=${instant(to)}`));
      setFindings([]);
      setConclusion('');
    }, 'Summary loaded. It shows metadata only; no chat content.');
  };
  async function sign(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post('/audit-reviews', {
        from: instant(from),
        to: instant(to),
        conclusion: conclusion || undefined,
        summaryDigest: shown!.summaryDigest,
        findings: findings.filter(f => f.text.trim()),
        reason,
        proof,
      });
      setShown(undefined);
      setReason('');
      await refresh();
    }, 'Period signed off as Reviewed and recorded in the Trail.');
    setProof(undefined);
  }
  const needsFinding = shown?.summary.flags.some(f => f.severity === 'attention') && !findings.some(f => f.text.trim());
  return (
    <section className="section admin-form">
      <div className="section-heading">
        <h3>Audit trail review</h3>
        <span className="caption">Metadata only</span>
      </div>
      {overview?.status.overdue && (
        <p className="callout error" role="alert">
          The review was due {overview.status.dueAt && time(overview.status.dueAt)}. Last reviewed to{' '}
          {overview.status.lastReviewedTo ? time(overview.status.lastReviewedTo) : 'never'}.
        </p>
      )}
      <ul>
        {overview?.reviews.map(review => (
          <li key={review.id}>
            {review.from.slice(0, 10)} to {review.to.slice(0, 10)} · signed by {review.signedBy} · {review.findings}{' '}
            finding(s), {review.attentionFlags} flag(s)
            {review.chainVerified === false && ' · chain broken'}{' '}
            <button
              type="button"
              className="secondary small"
              onClick={() =>
                void state.action(
                  () => api.openRecord(`/audit-reviews/${review.id}/report`, `pin-audit-review-${review.id}.html`),
                  'Signed review opened. Print it to PDF from the browser.',
                )
              }
            >
              Signed report
            </button>{' '}
            <button
              type="button"
              className="secondary small"
              onClick={() =>
                void state.action(
                  () =>
                    api.openRecord(
                      `/audit-reviews/${review.id}/report?format=pdf`,
                      `pin-audit-review-${review.id}.pdf`,
                    ),
                  'Signed review PDF opened.',
                )
              }
            >
              PDF
            </button>
            {review.conclusion && <span> · {review.conclusion}</span>}
            {review.conclusion && state.profile?.inkExport && (
              <button
                type="button"
                className="secondary small"
                onClick={() =>
                  void state.action(
                    () =>
                      api.openRecord(
                        '/audit-reviews/' + review.id + '/report?format=ink',
                        'pin-review-' + review.id + '.ink',
                      ),
                    'Ink export downloaded without an independent timestamp.',
                  )
                }
              >
                Ink
              </button>
            )}
          </li>
        ))}
      </ul>
      {overview?.reviews.length === 0 && (
        <p className="caption">No review has been signed yet. A QA reviewer signs off the first period below.</p>
      )}
      {canReview ? (
        <>
          <form className="form-grid" onSubmit={load}>
            <label>
              From (UTC, inclusive)
              <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} required />
            </label>
            <label>
              To (UTC, exclusive)
              <input
                type="date"
                value={to}
                max={midnight(Date.now() + DAY)}
                onChange={e => setTo(e.target.value)}
                required
              />
            </label>
            <button className="primary" disabled={state.busy || !from || !to}>
              Show summary
            </button>
            {(!from || !to) && <span className="caption">Pick the start and end of the period.</span>}
          </form>
          {shown && (
            <form onSubmit={sign} className="admin-form">
              <SummaryView summary={shown.summary} />
              <label>
                Qualification conclusion (optional, required for Ink export)
                <select value={conclusion} onChange={event => setConclusion(event.target.value)}>
                  <option value="">Record review only</option>
                  <option value="action-required">Action required</option>
                  <option value="not-qualified">Not qualified</option>
                  <option value="remains-qualified">Remains qualified</option>
                </select>
              </label>
              <FindingsEditor gradeRequired={!!conclusion} findings={findings} onChange={setFindings} />
              <p className="caption">Signature meaning: Reviewed. Your name, time and sign-in method are recorded.</p>
              <label>
                Reason
                <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
              </label>
              <Reauth
                api={api}
                purpose={purposes.auditReviewSign(instant(from), instant(to))}
                proof={proof}
                onProof={setProof}
              />
              {needsFinding && <p className="caption">Flagged items need at least one finding before sign-off.</p>}
              <button className="primary" disabled={state.busy || reason.trim().length < 3 || !proof || needsFinding}>
                Sign off period
              </button>
              {!needsFinding && confirmHint(reason, proof) && <p className="caption">{confirmHint(reason, proof)}</p>}
            </form>
          )}
          {overview && <AuditReviewSettings api={api} state={state} settings={overview.settings} onSaved={refresh} />}
        </>
      ) : (
        <p className="caption">Only a QA reviewer can summarise and sign off periods. This list shows outcomes.</p>
      )}
    </section>
  );
}

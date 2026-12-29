import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import { offerFiles, type OfferedFile } from './files';
import type { WorkspaceState } from './useWorkspace';
import { Status, time } from './ui';
import { QualificationRunForm, ResultReviewForm, WaiverForm, type Candidate } from './QualificationActions';
import { canWaive, cellLabel, type WaiverRecord } from './qualificationWaiver';
import type { Testset } from './GovernanceAdmin';
import './qualification.css';

interface View {
  gaps: string[];
  legacy: boolean;
  testsets: Testset[];
  targets: { usecaseVersion: number; testsetIds: string[]; candidates: Candidate[] }[];
  results: any[];
  reviews: any[];
  waivers: WaiverRecord[];
  runs: any[];
  openTriggers: { trigger: string; status: string; detail: string }[];
}
interface Props {
  api: PinApi;
  state: WorkspaceState;
  usecaseId: string;
}

/** Per use case: what blocks approval, results per route revision, runs, reviews, triggers and downloads. */
export function UsecaseQualification({ api, state, usecaseId }: Props) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>();
  const [running, setRunning] = useState<{ version: number; candidate: Candidate }>();
  const [waiving, setWaiving] = useState<{ version: number; candidate: Candidate; testsetId: string }>();
  const load = async () => setView(await api.get<View>(`/usecases/${usecaseId}/qualification`));
  const busy = view?.runs.some(run => run.status === 'running');
  useEffect(() => {
    if (!open) return;
    void load().catch(error => state.setError(message(error)));
  }, [open, usecaseId]);
  useEffect(() => {
    if (!open || !busy) return;
    const timer = setInterval(() => void load().catch(() => undefined), 2000);
    return () => clearInterval(timer);
  }, [open, busy]);
  return (
    <details className="qualification" onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary>Qualification</summary>
      {!view ? (
        <p className="caption">Loading…</p>
      ) : (
        <>
          {view.legacy && (
            <p className="callout">The approved version predates Annex 22 fields; it is not qualified.</p>
          )}
          <Waivers waivers={view.waivers ?? []} />
          {view.gaps.length > 0 && <p className="callout">Before approval: {view.gaps.join('; ')}.</p>}
          {view.targets.map(target => (
            <Matrix
              key={target.usecaseVersion}
              target={target}
              testsets={view.testsets}
              view={view}
              actor={state.profile?.actor}
              onRun={candidate => setRunning({ version: target.usecaseVersion, candidate })}
              onWaive={(candidate, testsetId) => setWaiving({ version: target.usecaseVersion, candidate, testsetId })}
            />
          ))}
          {waiving && (
            <WaiverForm
              key={`${waiving.candidate.revisionId}:${waiving.testsetId}`}
              api={api}
              state={state}
              usecaseId={usecaseId}
              usecaseVersion={waiving.version}
              candidate={waiving.candidate}
              testsetId={waiving.testsetId}
              testsetName={view.testsets.find(set => set.id === waiving.testsetId)?.name ?? waiving.testsetId}
              onDone={async () => {
                setWaiving(undefined);
                await load();
              }}
            />
          )}
          {running && (
            <QualificationRunForm
              api={api}
              state={state}
              usecaseId={usecaseId}
              usecaseVersion={running.version}
              candidate={running.candidate}
              onDone={async () => {
                setRunning(undefined);
                await load();
              }}
            />
          )}
          <Results api={api} state={state} view={view} reload={load} />
          <Triggers triggers={view.openTriggers} />
          <Downloads api={api} state={state} usecaseId={usecaseId} />
        </>
      )}
    </details>
  );
}

/** Waivers come first and in warning colours: a waiver replaces a test review, so nobody should miss one. */
function Waivers({ waivers }: { waivers: WaiverRecord[] }) {
  if (!waivers.length) return null;
  return (
    <div className="callout waivers" role="note">
      <strong>
        {waivers.length} test set{waivers.length === 1 ? '' : 's'} waived instead of reviewed
      </strong>
      <ul className="criteria">
        {waivers.map(w => (
          <li key={w.id}>
            {w.route ? `${w.route} v${w.revisionVersion} · ` : ''}
            {w.testsetId}: waived by {w.waivedBy} on {time(w.createdAt)}. Reason: {w.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Matrix({
  target,
  testsets,
  view,
  actor,
  onRun,
  onWaive,
}: {
  target: View['targets'][number];
  testsets: Testset[];
  view: View;
  actor: { id: string; roles?: string[] } | undefined;
  onRun: (candidate: Candidate) => void;
  onWaive: (candidate: Candidate, testsetId: string) => void;
}) {
  const name = (id: string) => testsets.find(set => set.id === id)?.name ?? id;
  const cell = (candidate: Candidate, testsetId: string) => cellLabel(candidate, testsetId, view.waivers ?? []);
  return (
    <div className="table-scroll">
      <p className="caption">Version {target.usecaseVersion} against its qualified routes</p>
      <table className="budget-table">
        <thead>
          <tr>
            <th>Route revision</th>
            {target.testsetIds.map(id => (
              <th key={id}>{name(id)}</th>
            ))}
            <th />
          </tr>
        </thead>
        <tbody>
          {target.candidates.map(candidate => (
            <tr key={candidate.revisionId}>
              <td>
                {candidate.route} v{candidate.version} <Status value={candidate.status} />
                <div className="caption mono">config {candidate.configDigest.slice(0, 12)}</div>
              </td>
              {target.testsetIds.map(id => (
                <td key={id}>
                  {cell(candidate, id)}
                  {canWaive(actor, candidate, id, view.results) && (
                    <>
                      {' '}
                      <button type="button" className="text-button" onClick={() => onWaive(candidate, id)}>
                        Waive…
                      </button>
                    </>
                  )}
                </td>
              ))}
              <td>
                <button type="button" className="text-button" onClick={() => onRun(candidate)}>
                  Run
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Results({
  api,
  state,
  view,
  reload,
}: {
  api: PinApi;
  state: WorkspaceState;
  view: View;
  reload: () => Promise<void>;
}) {
  const actor = state.profile?.actor;
  const canReview = (result: any) =>
    actor &&
    actor.id !== result.runBy &&
    (actor.role === 'admin' || actor.scopes.includes('gates:decide')) &&
    !view.reviews.some(review => review.resultId === result.id && review.reviewedBy === actor.id);
  const pending = view.runs.filter(run => run.status !== 'completed');
  return (
    <div className="qualification-results">
      <span className="eyebrow">Results</span>
      {pending.map(run => (
        <p className="caption" key={run.id}>
          Run on {run.revisionId}: <Status value={run.status} /> {run.error ?? ''}
        </p>
      ))}
      {view.results.length === 0 && <p className="caption">No results yet.</p>}
      {view.results.map(result => {
        const reviews = view.reviews.filter(review => review.resultId === result.id);
        return (
          <details className="usecase-row" key={result.id}>
            <summary>
              <strong>{result.testsetName}</strong>
              <span className="caption">
                {result.revisionId} · {time(result.createdAt)} ·{' '}
                {reviews.length ? `reviewed by ${reviews.map(r => r.reviewedBy).join(', ')}` : 'not reviewed'}
              </span>
              <Status value={result.verdict === 'pass' ? 'approved' : 'rejected'} />
            </summary>
            <ul className="criteria">
              {result.criteria.map((c: any) => (
                <li key={c.metric}>
                  {c.metric}: {c.value ?? 'not measurable'} against {c.threshold} — {c.passed ? 'met' : 'not met'}
                </li>
              ))}
            </ul>
            <p className="caption mono">
              Run by {result.runBy} · config {result.configDigest}
            </p>
            {canReview(result) && <ResultReviewForm api={api} state={state} resultId={result.id} onDone={reload} />}
          </details>
        );
      })}
    </div>
  );
}

function Triggers({ triggers }: { triggers: View['openTriggers'] }) {
  if (!triggers.length) return null;
  return (
    <div>
      <span className="eyebrow">Reassessment triggers</span>
      <ul className="criteria">
        {triggers.map((t, index) => (
          <li key={index}>
            <Status value={t.status === 'open' ? 'pending' : t.status} /> {t.trigger.replaceAll('-', ' ')}: {t.detail}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Downloads({ api, state, usecaseId }: { api: PinApi; state: WorkspaceState; usecaseId: string }) {
  async function pack() {
    await state.action(async () => {
      const bundle = await api.get<any>(`/usecases/${usecaseId}/qualification-pack`);
      const base = `qualification-pack-${usecaseId}`;
      const bytes = Uint8Array.from(atob(bundle.pdfBase64), ch => ch.charCodeAt(0));
      return offerFiles([
        { name: `${base}.json`, content: JSON.stringify(bundle, null, 2) },
        { name: `${base}.html`, content: bundle.html, type: 'text/html' },
        { name: `${base}.pdf`, content: bytes, type: 'application/pdf' },
      ]);
    }, 'Qualification pack exported and recorded in the Trail.');
  }
  async function datasets() {
    await state.action(async () => {
      const exported = await api.get<any>(`/usecases/${usecaseId}/qualification-export`);
      const files: OfferedFile[] = exported.testsets.flatMap((set: any) => [
        { name: `${set.testsetId}.inspect.jsonl`, content: set.inspectJsonl, type: 'application/jsonl' },
        { name: `${set.testsetId}.promptfoo-tests.json`, content: JSON.stringify(set.promptfooTests, null, 2) },
      ]);
      files.push({ name: `${usecaseId}.results.jsonl`, content: exported.resultsJsonl, type: 'application/jsonl' });
      return offerFiles(files);
    }, 'Test sets exported for Inspect AI and promptfoo.');
  }
  return (
    <div className="button-row">
      <button type="button" className="secondary" disabled={state.busy} onClick={() => void pack()}>
        Download qualification pack
      </button>
      <button type="button" className="text-button" disabled={state.busy} onClick={() => void datasets()}>
        Export for Inspect AI / promptfoo
      </button>
    </div>
  );
}

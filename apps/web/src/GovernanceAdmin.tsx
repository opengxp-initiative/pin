import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Json } from './ui';
import { UsecaseProposal } from './UsecaseProposal';
import { UsecaseRegister } from './UsecaseRegister';
import type { Usecase } from './usecase';
import { TestsetForm } from './TestsetForm';
export interface Testcase {
  input: string;
  expected: string;
  rubric: string;
  checks?: Record<string, string | string[]>;
}
export interface Testset {
  id: string;
  name: string;
  usecaseId: string;
  cases: Testcase[];
  digest: string;
  frozenAt: string;
}
export function GovernanceAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [usecases, setUsecases] = useState<Usecase[]>([]);
  const [sets, setSets] = useState<Testset[]>([]);
  const [aggregate, setAggregate] = useState<{
    suppressed: boolean;
    minimumCohort?: number;
    counts?: Record<string, number>;
  }>();
  const [proposing, setProposing] = useState(false);
  async function refresh() {
    const [uses, frozen, summary] = await Promise.all([
      api.get<Usecase[]>('/usecases'),
      api.get<Testset[]>('/testsets'),
      api.get<{ suppressed: boolean; minimumCohort?: number; counts?: Record<string, number> }>(
        '/evaluations/aggregate',
      ),
    ]);
    setUsecases(uses);
    setSets(frozen);
    setAggregate(summary);
  }
  useEffect(() => {
    void refresh().catch(error => state.setError(message(error)));
  }, [api]);
  return (
    <>
      {proposing && <UsecaseProposal api={api} state={state} refresh={refresh} onClose={() => setProposing(false)} />}
      <section className="section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Intended use</span>
            <h3>Use-case register</h3>
          </div>
          <div className="register-actions">
            <button className="secondary" disabled={state.busy} onClick={() => void state.action(refresh)}>
              Refresh register
            </button>
            <button className="primary" disabled={proposing} onClick={() => setProposing(true)}>
              Propose a use case
            </button>
          </div>
        </div>
        <UsecaseRegister api={api} state={state} usecases={usecases} refresh={refresh} canRevise testsets={sets} />
      </section>
      <TestsetForm api={api} state={state} usecases={usecases} refresh={refresh} />
      <section className="section">
        <div className="section-heading">
          <h3>Frozen test sets</h3>
          <span className="caption">{sets.length} retained sets</span>
        </div>
        {sets.length ? (
          sets.map(set => (
            <details className="usecase-row" key={set.id}>
              <summary>
                <strong>{set.name}</strong>
                <span className="caption">{set.cases.length} cases</span>
              </summary>
              <p className="caption">Frozen {new Date(set.frozenAt).toLocaleString()}</p>
              <p className="digest">SHA-256 {set.digest}</p>
              <Json value={set.cases} />
            </details>
          ))
        ) : (
          <p className="caption">
            No frozen test sets. Add synthetic cases with clear review criteria in the form above, then freeze them.
          </p>
        )}
      </section>
      <section className="section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Purpose-limited aggregate</span>
            <h3>Review outcomes</h3>
          </div>
        </div>
        {aggregate?.suppressed ? (
          <p className="callout">
            Results are suppressed until at least {aggregate.minimumCohort || 3} distinct reviewers contribute.
            Individual reviewer metrics are not shown.
          </p>
        ) : aggregate?.counts ? (
          <div className="aggregate-counts">
            {Object.entries(aggregate.counts).map(([outcome, count]) => (
              <div key={outcome}>
                <strong>{count}</strong>
                <span>{outcome.replaceAll('-', ' ')}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="caption">Loading review aggregate…</p>
        )}
      </section>
    </>
  );
}

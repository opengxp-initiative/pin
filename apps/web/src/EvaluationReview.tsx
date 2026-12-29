import { useEffect, useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import type { Testset } from './GovernanceAdmin';
export function EvaluationReview({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [sets, setSets] = useState<Testset[]>([]);
  const [testsetId, setTestsetId] = useState('');
  const [caseIndex, setCaseIndex] = useState(0);
  const [outcome, setOutcome] = useState('needs-review');
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  useEffect(() => {
    void api
      .get<Testset[]>('/testsets')
      .then(sets => {
        setSets(sets);
        setTestsetId(sets[0]?.id || '');
      })
      .catch(error => state.setError(message(error)));
  }, [api]);
  const testset = sets.find(set => set.id === testsetId);
  const testcase = testset?.cases[caseIndex];
  const canReview =
    state.detail &&
    state.detail.run.actorId !== state.profile?.actor.id &&
    ['reviewer', 'admin'].includes(state.profile?.actor.role || '');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await state.action(
      () => api.post('/evaluations', { runId: state.detail!.run.id, testsetId, caseIndex, outcome, reason, proof }),
      'Evaluation retained with the run configuration, frozen test-set digest and output revision.',
    );
    setProof(undefined);
  }
  if (!canReview) return null;
  return (
    <form className="section admin-form" onSubmit={submit}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">Human evaluation</span>
          <h3>Review against a frozen test case</h3>
        </div>
      </div>
      {sets.length ? (
        <>
          <div className="form-grid">
            <label>
              Frozen test set
              <select
                value={testsetId}
                onChange={e => {
                  setTestsetId(e.target.value);
                  setCaseIndex(0);
                }}
              >
                {sets.map(set => (
                  <option key={set.id} value={set.id}>
                    {set.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Case
              <select value={caseIndex} onChange={e => setCaseIndex(Number(e.target.value))}>
                {testset?.cases.map((_, index) => (
                  <option value={index} key={index}>
                    Case {index + 1}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {testcase && (
            <div className="testcase">
              <label>
                Frozen input<pre className="draft-preview">{testcase.input}</pre>
              </label>
              <label>
                Expected output<pre className="draft-preview">{testcase.expected}</pre>
              </label>
              <label>
                Review rubric<pre className="draft-preview">{testcase.rubric}</pre>
              </label>
              <p className="caption digest">Test-set SHA-256 {testset?.digest}</p>
            </div>
          )}
          <label>
            Actual run output
            <pre className="draft-preview">
              {state.detail?.run.output ||
                'No model output is retained. Inspect the deterministic report and exact proposals above before recording an evaluation.'}
            </pre>
          </label>
          <label>
            Outcome
            <select value={outcome} onChange={e => setOutcome(e.target.value)}>
              <option value="needs-review">Needs review</option>
              <option value="pass">Pass</option>
              <option value="fail">Fail</option>
            </select>
          </label>
          <label>
            Review reason
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} minLength={3} required />
          </label>
          <Reauth
            api={api}
            purpose={purposes.evaluationReview(state.detail!.run.id, caseIndex)}
            proof={proof}
            onProof={setProof}
          />
          <button className="primary" disabled={state.busy || !proof}>
            Record evaluation
          </button>
        </>
      ) : (
        <p className="caption">
          An administrator must freeze a test set before evaluation. Assigned review authority is checked by the
          service.
        </p>
      )}
    </form>
  );
}

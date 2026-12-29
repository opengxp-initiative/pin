import { useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import type { PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import type { Usecase } from './usecase';

/** One case as edited: list checks are one entry per line. */
interface CaseDraft {
  input: string;
  expected: string;
  rubric: string;
  requiredPhrases: string;
  forbiddenPhrases: string;
  requiredCitations: string;
  regex: string;
  jsonRequiredKeys: string;
}
const blank: CaseDraft = {
  input: '',
  expected: '',
  rubric: '',
  requiredPhrases: '',
  forbiddenPhrases: '',
  requiredCitations: '',
  regex: '',
  jsonRequiredKeys: '',
};
const lists = ['requiredPhrases', 'forbiddenPhrases', 'requiredCitations', 'jsonRequiredKeys'] as const;
const checkLabels: Record<(typeof lists)[number] | 'regex', string> = {
  requiredPhrases: 'Required phrases (one per line)',
  forbiddenPhrases: 'Forbidden phrases (one per line)',
  requiredCitations: 'Required citations (one per line)',
  jsonRequiredKeys: 'Required JSON keys (one per line)',
  regex: 'Regular expression the output must match',
};

interface Props {
  api: PinApi;
  state: WorkspaceState;
  usecases: Usecase[];
  refresh: () => Promise<void>;
}

/** Freezes synthetic test cases with deterministic checks. Freezing needs a reason and a fresh confirmation. */
export function TestsetForm({ api, state, usecases, refresh }: Props) {
  const ids = [...new Set(usecases.map(usecase => usecase.id))];
  const [usecaseId, setUsecaseId] = useState(ids[0] ?? '');
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [cases, setCases] = useState<CaseDraft[]>([blank]);
  const [proof, setProof] = useState<FreshProof>();
  const target = usecaseId || ids[0] || '';
  async function freeze(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post('/testsets', { usecaseId: target, name, cases: cases.map(payload), reason, proof });
      await refresh();
      setName('');
      setReason('');
      setCases([blank]);
    }, 'Test cases frozen with a retained content digest.');
    setProof(undefined);
  }
  const edit = (index: number, patch: Partial<CaseDraft>) =>
    setCases(current => current.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  return (
    <form className="section admin-form" onSubmit={freeze}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">Independent test data</span>
          <h3>Freeze a test set</h3>
        </div>
      </div>
      <div className="form-grid">
        <label>
          Name
          <input value={name} onChange={e => setName(e.target.value)} minLength={3} required />
        </label>
        <label>
          Use case
          <select value={target} onChange={e => setUsecaseId(e.target.value)}>
            {ids.map(id => (
              <option key={id} value={id}>
                {usecases.find(usecase => usecase.id === id)?.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {cases.map((item, index) => (
        <div className="testcase" key={index}>
          <div className="section-heading">
            <strong>Case {index + 1}</strong>
            {cases.length > 1 && (
              <button
                type="button"
                className="text-button"
                onClick={() => setCases(current => current.filter((_, i) => i !== index))}
              >
                Remove case
              </button>
            )}
          </div>
          {(['input', 'expected', 'rubric'] as const).map(key => (
            <label key={key}>
              {{ input: 'Input', expected: 'Expected result', rubric: 'Review rubric' }[key]}
              <textarea
                value={item[key]}
                onChange={e => edit(index, { [key]: e.target.value })}
                rows={2}
                maxLength={12000}
                required
              />
            </label>
          ))}
          <details>
            <summary className="caption">Deterministic checks (a case without checks is not scored)</summary>
            <div className="form-grid">
              {[...lists, 'regex' as const].map(key => (
                <label key={key}>
                  {checkLabels[key]}
                  <textarea value={item[key]} rows={2} onChange={e => edit(index, { [key]: e.target.value })} />
                </label>
              ))}
            </div>
          </details>
        </div>
      ))}
      <div className="button-row">
        <button
          type="button"
          className="secondary"
          disabled={cases.length >= 30}
          onClick={() => setCases(current => [...current, blank])}
        >
          Add case
        </button>
      </div>
      <label>
        Freeze reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.testsetFreeze(target)} proof={proof} onProof={setProof} />
      <button className="primary" disabled={state.busy || !target || !proof}>
        Freeze exact test set
      </button>
      <p className="caption">
        Freezing records the cases, expected results and checks under one digest. Qualification runs score model output
        against these checks and the use case’s acceptance criteria.
      </p>
    </form>
  );
}

function payload(item: CaseDraft) {
  const split = (value: string) =>
    value
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  const checks = Object.fromEntries(
    [
      ...lists.map(key => [key, split(item[key])] as const).filter(([, list]) => list.length),
      ...(item.regex.trim() ? [['regex', item.regex.trim()] as const] : []),
    ].map(([key, value]) => [key, value]),
  );
  return {
    input: item.input,
    expected: item.expected,
    rubric: item.rubric,
    ...(Object.keys(checks).length > 0 && { checks }),
  };
}

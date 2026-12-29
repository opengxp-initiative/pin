import type { Testset } from './GovernanceAdmin';
import './qualification.css';
import type { Annex22Draft } from './annex22-draft';

export const metrics = [
  ['case-pass-rate', 'Case pass rate ≥'],
  ['required-phrase-rate', 'Required-phrase rate ≥'],
  ['citation-rate', 'Citation rate ≥'],
  ['schema-valid-rate', 'Schema-valid rate ≥'],
  ['match-rate', 'Exact/regex match rate ≥'],
  ['forbidden-phrase-violations', 'Forbidden-phrase violations ≤'],
] as const;
const triggers = ['model-change', 'config-change', 'drift-signal', 'near-zero-edit-rate', 'periodic'];
const levels = ['none', 'low', 'medium', 'high'];

interface Props {
  value: Annex22Draft;
  onChange: (next: Annex22Draft) => void;
  /** Frozen test sets of this use case; empty while it is first proposed. */
  testsets: Testset[];
}

export function Annex22Fields({ value, onChange, testsets }: Props) {
  const set = (patch: Partial<Annex22Draft>) => onChange({ ...value, ...patch });
  const text = (key: keyof Annex22Draft, label: string, placeholder = '') => (
    <label>
      {label}
      <textarea
        rows={2}
        value={value[key] as string}
        placeholder={placeholder}
        onChange={e => set({ [key]: e.target.value } as Partial<Annex22Draft>)}
      />
    </label>
  );
  const toggle = (list: string[], item: string) =>
    list.includes(item) ? list.filter(entry => entry !== item) : [...list, item];
  return (
    <fieldset className="annex22">
      <legend>Annex 22 record</legend>
      <p className="caption">
        Sections may be completed over several versions. Approval refuses until all are present.
      </p>
      {text('intendedUse', 'Intended use', 'Task, permitted output and excluded decisions')}
      <div className="form-grid">
        {(['patientSafety', 'productQuality', 'dataIntegrity'] as const).map(key => (
          <label key={key}>
            {
              {
                patientSafety: 'Patient-safety impact',
                productQuality: 'Product-quality impact',
                dataIntegrity: 'Data-integrity impact',
              }[key]
            }
            <select value={value[key]} onChange={e => set({ [key]: e.target.value })}>
              {levels.map(level => (
                <option key={level}>{level}</option>
              ))}
            </select>
          </label>
        ))}
        <label>
          GMP criticality
          <select value={value.gmpCriticality} onChange={e => set({ gmpCriticality: e.target.value })}>
            <option value="non-critical">Non-critical (required for generative models)</option>
            <option value="critical">Critical (cannot be approved)</option>
          </select>
        </label>
      </div>
      {text('riskRationale', 'Risk rationale')}
      <div className="field-group">
        <span className="field-label">Independent test data</span>
        {testsets.length ? (
          <div className="check-options">
            {testsets.map(testset => (
              <label key={testset.id}>
                <input
                  type="checkbox"
                  checked={value.testsetIds.includes(testset.id)}
                  onChange={() => set({ testsetIds: toggle(value.testsetIds, testset.id) })}
                />
                {testset.name} <span className="caption mono">{testset.digest.slice(0, 12)}</span>
              </label>
            ))}
          </div>
        ) : (
          <p className="caption">Freeze test sets for this use case, then reference them in a revision.</p>
        )}
      </div>
      {text(
        'independence',
        'Independence of the test data',
        'Who wrote it, and how it is kept apart from prompt development',
      )}
      <div className="field-group">
        <span className="field-label">Acceptance criteria (leave blank to omit)</span>
        <div className="form-grid">
          {metrics.map(([metric, label]) => (
            <label key={metric}>
              {label}
              <input
                type="number"
                min="0"
                step="any"
                value={value.criteria[metric] ?? ''}
                onChange={e => set({ criteria: { ...value.criteria, [metric]: e.target.value } })}
              />
            </label>
          ))}
        </div>
      </div>
      {text('confidence', 'Confidence notes')}
      {text('explainability', 'Explainability notes')}
      <div className="form-grid">
        {text('reviewRole', 'Human reviewer role', 'e.g. QA reviewer')}
        {text('reviewChecks', 'What the reviewer checks')}
        {text('monitoringMetrics', 'Monitoring metrics')}
        {text('monitoringFrequency', 'Monitoring frequency')}
        {text('monitoringOwner', 'Monitoring owner')}
        <label>
          Periodic review (months)
          <input
            type="number"
            min="1"
            max="60"
            value={value.intervalMonths}
            onChange={e => set({ intervalMonths: e.target.value })}
          />
        </label>
      </div>
      <div className="field-group">
        <span className="field-label">Reassessment triggers</span>
        <div className="check-options">
          {triggers.map(trigger => (
            <label key={trigger}>
              <input
                type="checkbox"
                checked={value.triggers.includes(trigger)}
                onChange={() => set({ triggers: toggle(value.triggers, trigger) })}
              />
              {trigger.replaceAll('-', ' ')}
            </label>
          ))}
        </div>
      </div>
      <div className="form-grid">
        <label>
          Qualified model routes
          <input value={value.routes} placeholder="test, local" onChange={e => set({ routes: e.target.value })} />
        </label>
        <label>
          Mode
          <select value={value.mode} onChange={e => set({ mode: e.target.value })}>
            <option value="documents">Documents</option>
            <option value="apps">Apps</option>
          </select>
        </label>
        <label>
          Preset
          <select value={value.preset} onChange={e => set({ preset: e.target.value })}>
            <option value="completeness">Completeness</option>
            <option value="general">General</option>
            <option value="application">Application</option>
          </select>
        </label>
      </div>
    </fieldset>
  );
}

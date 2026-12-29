// Token limits of a model route: form fields for proposals and revisions, and read-only rows for views.

export interface Limits {
  contextWindowTokens: number;
  maxOutputTokens: number;
  maxInputTokens: number | null;
  maxInstructionTokens: number;
}

/** Form state keeps strings; an empty input-limit field means "derived from the window". */
export type LimitDraft = Record<keyof Limits, string>;

export const limitDefaults: LimitDraft = {
  contextWindowTokens: '32768',
  maxOutputTokens: '4096',
  maxInputTokens: '',
  maxInstructionTokens: '4096',
};

export const draftOf = (limits: Limits): LimitDraft => ({
  contextWindowTokens: String(limits.contextWindowTokens),
  maxOutputTokens: String(limits.maxOutputTokens),
  maxInputTokens: limits.maxInputTokens == null ? '' : String(limits.maxInputTokens),
  maxInstructionTokens: String(limits.maxInstructionTokens),
});

/** Request fields; the server validates bounds and the window arithmetic. */
export const limitsBody = (draft: LimitDraft) => ({
  contextWindowTokens: Number(draft.contextWindowTokens),
  maxOutputTokens: Number(draft.maxOutputTokens),
  maxInputTokens: draft.maxInputTokens ? Number(draft.maxInputTokens) : null,
  maxInstructionTokens: Number(draft.maxInstructionTokens),
});

const fields: Array<{ key: keyof Limits; label: string; min: number; max: number; optional?: boolean }> = [
  { key: 'contextWindowTokens', label: 'Context window (tokens)', min: 1024, max: 2_000_000 },
  { key: 'maxOutputTokens', label: 'Output cap (tokens)', min: 16, max: 400_000 },
  { key: 'maxInputTokens', label: 'Input limit (tokens, optional)', min: 256, max: 2_000_000, optional: true },
  { key: 'maxInstructionTokens', label: 'Instruction limit (tokens)', min: 64, max: 32_768 },
];

export function LimitFields({ draft, onChange }: { draft: LimitDraft; onChange: (draft: LimitDraft) => void }) {
  return (
    <div className="form-grid">
      {fields.map(field => (
        <label key={field.key}>
          {field.label}
          <input
            type="number"
            min={field.min}
            max={field.max}
            step="1"
            value={draft[field.key]}
            required={!field.optional}
            placeholder={field.optional ? 'Window minus output cap' : undefined}
            onChange={event => onChange({ ...draft, [field.key]: event.target.value })}
          />
        </label>
      ))}
    </div>
  );
}

const count = (value: number) => value.toLocaleString('en-US');

export function inputLimit(limits: Limits) {
  return limits.maxInputTokens ?? limits.contextWindowTokens - limits.maxOutputTokens;
}

/** Read-only rows for a `dl.binding`; budget reservations price the output cap as the worst case. */
export function LimitRows({ limits }: { limits: Limits }) {
  return (
    <>
      <div>
        <dt>Context window / output cap</dt>
        <dd>
          {count(limits.contextWindowTokens)} / {count(limits.maxOutputTokens)} tokens
        </dd>
      </div>
      <div>
        <dt>Input limit</dt>
        <dd>
          {count(inputLimit(limits))} tokens{limits.maxInputTokens == null ? ' (window minus output cap)' : ''}
        </dd>
      </div>
      <div>
        <dt>Instruction limit</dt>
        <dd>{count(limits.maxInstructionTokens)} tokens</dd>
      </div>
    </>
  );
}

interface RunManifest {
  engine?: string;
  parameters?: Partial<Limits>;
}

/** Limits and engine frozen into a run's manifest; runs from before configurable limits show only their cap. */
export function RunLimitRows({ manifest }: { manifest?: RunManifest }) {
  const parameters = manifest?.parameters;
  return (
    <>
      {parameters?.contextWindowTokens ? (
        <LimitRows limits={parameters as Limits} />
      ) : (
        <div>
          <dt>Output cap</dt>
          <dd>{parameters?.maxOutputTokens ? `${count(parameters.maxOutputTokens)} tokens` : 'Not recorded'}</dd>
        </div>
      )}
      <div>
        <dt>Runtime engine</dt>
        <dd className="mono">{manifest?.engine ?? 'Not recorded'}</dd>
      </div>
    </>
  );
}

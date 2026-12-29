import type { WorkspaceState } from './useWorkspace';

export interface DraftValues {
  destination: string;
  format: string;
  content: string;
}

// The draft stays a raw textarea: what is typed here is exactly what is proposed.
export function DraftForm({
  state,
  values,
  onChange,
  onPropose,
}: {
  state: WorkspaceState;
  values: DraftValues;
  onChange: (values: DraftValues) => void;
  onPropose: () => void;
}) {
  const { destination, format, content } = values;
  return (
    <details className="section">
      <summary>Prepare your own draft</summary>
      <div className="draft-form">
        <div className="form-grid">
          <label>
            {state.grant ? 'Destination within the granted folder' : 'Draft filename'}
            <input value={destination} onChange={e => onChange({ ...values, destination: e.target.value })} required />
          </label>
          <label>
            Format
            <select
              value={format}
              onChange={e =>
                onChange({ ...values, format: e.target.value, destination: `review-draft.${e.target.value}` })
              }
            >
              <option value="md">Markdown</option>
              <option value="docx">Word document</option>
            </select>
          </label>
        </div>
        <label>
          Draft content
          <textarea
            rows={8}
            value={content}
            onChange={e => onChange({ ...values, content: e.target.value })}
            placeholder={'# Draft title\n\nWrite content for review…'}
          />
        </label>
        <button className="primary" disabled={state.busy || !content.trim() || !destination.trim()} onClick={onPropose}>
          Prepare review proposal
        </button>
      </div>
    </details>
  );
}

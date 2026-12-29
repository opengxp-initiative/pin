import { useState } from 'react';
import { textBase64, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
export function PasteSource({
  api,
  state,
  ensureRun,
  disabled,
}: {
  api: PinApi;
  state: WorkspaceState;
  ensureRun: () => Promise<string>;
  disabled: boolean;
}) {
  const [name, setName] = useState('synthetic-source.txt');
  const [text, setText] = useState('');
  async function retain(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || !text.trim()) return;
    await state.action(async () => {
      const id = await ensureRun();
      await api.post(`/runs/${id}/sources`, { name, rawBase64: textBase64(text) });
      await state.refreshDetail(id);
      setText('');
    }, 'Text source retained as an uploaded snapshot with server extraction.');
  }
  return (
    <details className="work-options paste-source">
      <summary>Paste text instead</summary>
      <form className="draft-form" onSubmit={retain}>
        <label>
          Source filename
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            pattern={'.+\\.(txt|md)'}
            maxLength={200}
            required
          />
        </label>
        <label>
          Source content
          <textarea
            value={text}
            onChange={e => setText(e.target.value)}
            rows={6}
            maxLength={200000}
            required
            placeholder="Paste synthetic TXT or Markdown material to retain its exact revision."
          />
        </label>
        <button className="secondary" disabled={disabled || !text.trim()}>
          Add text as a source
        </button>
      </form>
    </details>
  );
}

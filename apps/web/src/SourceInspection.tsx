import { useState } from 'react';
import type { PinApi, Proposal, Source } from './api';
import type { WorkspaceState } from './useWorkspace';
export function SourceInspection({ proposal, api, state }: { proposal: Proposal; api: PinApi; state: WorkspaceState }) {
  const [source, setSource] = useState<Source>();
  async function inspect(id: string, expected: string) {
    await state.action(async () => {
      const source = await api.get<Source>(`/sources/${id}`);
      if (source.digest !== expected) throw new Error('Source revision does not match the proposal binding.');
      setSource(source);
    }, 'Exact retained source revision inspected.');
  }
  if (!proposal.sourceIds.length) return null;
  return (
    <details className="source-bindings">
      <summary>Inspect the bound source revisions</summary>
      {proposal.sourceIds.map((id, index) => (
        <div className="source-binding" key={id}>
          <button className="text-button" onClick={() => void inspect(id, proposal.sourceDigests[index])}>
            {state.detail?.sources.find(source => source.id === id)?.name || id}
          </button>
          <span className="caption digest">SHA-256 {proposal.sourceDigests[index]}</span>
        </div>
      ))}
      {source && (
        <div className="source-binding">
          <strong>{source.name}</strong>
          <span className="caption digest">
            Source {source.id} · SHA-256 {source.digest}
          </span>
          <pre className="draft-preview">{source.text}</pre>
        </div>
      )}
    </details>
  );
}

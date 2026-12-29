import { useState, type ReactNode } from 'react';
import type { PinApi, Source } from './api';
import type { Citation } from './Markdown';
import type { WorkspaceState } from './useWorkspace';

// Opens the exact retained revision behind a citation; refuses a revision whose digest differs.
export function useSourceViewer(
  api: PinApi,
  state: WorkspaceState,
): { open: (c: Citation) => void; viewer: ReactNode } {
  const [source, setSource] = useState<Source>();
  const open = (citation: Citation) =>
    void state.action(async () => {
      const found = await api.get<Source>(`/sources/${citation.sourceId}`);
      if (citation.digest && found.digest !== citation.digest)
        throw new Error('The retained source revision does not match this citation.');
      setSource(found);
    }, 'Cited source revision inspected.');
  const viewer = source && (
    <details className="source" open key={source.id}>
      <summary>
        <strong>{source.name}</strong>
        <button type="button" className="text-button" onClick={() => setSource(undefined)}>
          Close
        </button>
      </summary>
      <p className="caption digest">
        Source {source.id} · SHA-256 {source.digest}
      </p>
      {source.extractionInfo?.ocrUsed && (
        <p className="caption warning" role="note">
          {source.extractionInfo.lowConfidence
            ? 'OCR text with low confidence, verify against source.'
            : 'OCR text, verify against source.'}{' '}
          Engine {source.extractionInfo.engine} {source.extractionInfo.version}
          {source.extractionInfo.language ? `, language ${source.extractionInfo.language}` : ''}
          {source.extractionInfo.confidence !== null ? `, confidence ${source.extractionInfo.confidence}` : ''}.
        </p>
      )}
      {!!source.extractionInfo?.trackedChanges && (
        <p className="caption" role="note">
          {source.extractionInfo.trackedChanges} tracked changes are shown inline as insertion or deletion with author
          and date.
        </p>
      )}
      <pre className="draft-preview">{source.text}</pre>
    </details>
  );
  return { open, viewer };
}

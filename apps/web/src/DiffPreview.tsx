import { useMemo } from 'react';
import type { Proposal } from './api';
export function DiffPreview({ proposal }: { proposal: Proposal }) {
  const before = destinationText(proposal);
  const lines = useMemo(
    () => (before === undefined ? [] : changedLines(before, proposal.content)),
    [before, proposal.content],
  );
  return (
    <details className="diff-preview" open>
      <summary>Changes against {proposal.destinationDigest ? 'retained destination' : 'a new file'}</summary>
      {before === undefined ? (
        <p className="callout">
          A readable destination snapshot is required before this replacement can be reviewed. Retain the original
          revision and prepare a fresh proposal.
        </p>
      ) : (
        <div className="diff-lines" aria-label="Proposed content changes">
          {lines.length ? (
            lines.map((line, index) => (
              <div className={`diff-line ${line.kind}`} key={index}>
                <span aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span>
                <span>{line.text || ' '}</span>
              </div>
            ))
          ) : (
            <p className="caption">No content changes.</p>
          )}
        </div>
      )}
      {proposal.format === 'docx' && (
        <p className="caption">
          This comparison uses extracted text. Word formatting is not represented; download the exact DOCX for layout
          review.
        </p>
      )}
    </details>
  );
}
export function destinationText(proposal: Proposal): string | undefined {
  if (!proposal.destinationDigest) return '';
  const record = proposal as unknown as {
    destinationText?: string;
    destinationContent?: string | { text?: string; rawBase64?: string };
  };
  if (typeof record.destinationText === 'string') return record.destinationText;
  if (
    record.destinationContent &&
    typeof record.destinationContent === 'object' &&
    typeof record.destinationContent.text === 'string'
  )
    return record.destinationContent.text;
  if (proposal.kind !== 'fixture' && !/\.(md|txt)$/i.test(proposal.destination)) return undefined;
  const base64 =
    typeof record.destinationContent === 'string' ? record.destinationContent : record.destinationContent?.rawBase64;
  if (!base64) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0)));
  } catch {
    return undefined;
  }
}
function changedLines(before: string, after: string): { kind: string; text: string }[] {
  if (before === after) return [];
  const oldLines = before ? before.split('\n') : [];
  const newLines = after.split('\n');
  let start = 0;
  let end = 0;
  while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) start++;
  while (end < Math.min(oldLines.length, newLines.length) - start && oldLines.at(-1 - end) === newLines.at(-1 - end))
    end++;
  return [
    ...oldLines.slice(0, start).map(text => ({ kind: 'same', text })),
    ...oldLines.slice(start, oldLines.length - end).map(text => ({ kind: 'removed', text })),
    ...newLines.slice(start, newLines.length - end).map(text => ({ kind: 'added', text })),
    ...oldLines.slice(oldLines.length - end).map(text => ({ kind: 'same', text })),
  ];
}

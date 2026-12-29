import type { ReactNode } from 'react';
import { Json, time } from './ui';
import { collapseDeltas } from './trailRows';

interface Row {
  seq: number;
  type: string;
  data: unknown;
  createdAt: string;
}

export function TrailEvents<T extends Row>({ events, details }: { events: T[]; details?: (event: T) => ReactNode }) {
  return (
    <div className="event-list">
      {collapseDeltas(events).map(row =>
        row.kind === 'chunks' ? (
          <div className="event-row chunk-row" key={row.first.seq}>
            <div className="event-summary">
              <span className="event-seq">{row.first.seq}</span>
              <strong>Model output streamed · {row.count} chunks</strong>
              <span>{time(row.last.createdAt)}</span>
            </div>
          </div>
        ) : (
          <details className="event-row" key={row.entry.seq}>
            <summary>
              <span className="event-seq">{row.entry.seq}</span>
              <strong>{row.entry.type.replaceAll('_', ' ')}</strong>
              <span>{time(row.entry.createdAt)}</span>
            </summary>
            {details?.(row.entry)}
            <Json value={row.entry.data} />
          </details>
        ),
      )}
    </div>
  );
}

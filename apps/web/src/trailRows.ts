export const deltaType = 'text_delta';

export type TrailRow<T> = { kind: 'entry'; entry: T } | { kind: 'chunks'; count: number; first: T; last: T };

// Consecutive streamed text deltas become one row; the Trail stays readable and exact.
export function collapseDeltas<T extends { type: string }>(entries: T[]): TrailRow<T>[] {
  const rows: TrailRow<T>[] = [];
  for (const entry of entries) {
    const previous = rows.at(-1);
    if (entry.type !== deltaType) rows.push({ kind: 'entry', entry });
    else if (previous?.kind === 'chunks') {
      previous.count++;
      previous.last = entry;
    } else rows.push({ kind: 'chunks', count: 1, first: entry, last: entry });
  }
  return rows;
}

export function visibleCount(entries: { type: string }[]): number {
  return entries.filter(entry => entry.type !== deltaType).length;
}

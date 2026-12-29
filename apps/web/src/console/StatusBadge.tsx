import { statusLabel } from './labels';

/** A status in plain words; the technical value stays in the tooltip and drives the colour. */
export function StatusBadge({ value }: { value: string }) {
  return (
    <span className={`status ${value}`} title={value}>
      {statusLabel(value)}
    </span>
  );
}

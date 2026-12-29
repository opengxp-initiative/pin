import { useEffect, useState } from 'react';

export interface Spend {
  settledUsd: number;
  heldUsd: number;
  uncertainUsd: number;
}
export interface LayerRow extends Spend {
  subjectId: string;
  label: string;
  capUsd: number | null;
}
export interface Overview {
  settings: { resetDay: number; utcOffsetMinutes: number };
  periodStart: string;
  periodEnd: string;
  workspace: LayerRow;
  teams: (LayerRow & { memberIds: string[] })[];
}
export const usd = (value: number) => `$${value.toFixed(2)}`;
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function SpendCells({ row }: { row: Spend }) {
  return (
    <>
      <td>{usd(row.settledUsd)}</td>
      <td>{usd(row.heldUsd)}</td>
      <td>{row.uncertainUsd > 0 ? <strong>{usd(row.uncertainUsd)}</strong> : usd(0)}</td>
    </>
  );
}

// Layers: workspace, teams, people. Every paid attempt must fit all of those that apply to it.

export function CapRow({
  row,
  scope,
  name,
  ready,
  onSave,
}: {
  row: LayerRow;
  scope: string;
  name: string;
  ready: boolean;
  onSave: (scope: string, subject: string, value: string) => void;
}) {
  const [value, setValue] = useState(row.capUsd === null ? '' : String(row.capUsd));
  useEffect(() => setValue(row.capUsd === null ? '' : String(row.capUsd)), [row.capUsd]);
  const dirty = value !== (row.capUsd === null ? '' : String(row.capUsd));
  return (
    <tr>
      <td>{name}</td>
      <td>
        <input
          type="number"
          min="0.01"
          step="0.01"
          value={value}
          aria-label={`Cap for ${name}`}
          placeholder="No limit"
          onChange={e => setValue(e.target.value)}
        />
        <button
          type="button"
          className="text-button"
          disabled={!dirty || !ready}
          onClick={() => onSave(scope, row.subjectId, value)}
        >
          Save
        </button>
      </td>
      <SpendCells row={row} />
    </tr>
  );
}

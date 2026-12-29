import type { WorkspaceState } from './useWorkspace';
import { presetLabel } from './models';
import { Field } from './layout';
export function ControlledControls({ state, mode }: { state: WorkspaceState; mode: 'documents' | 'apps' }) {
  const run = state.detail?.run.mode === mode ? state.detail.run : undefined;
  return (
    <Field label="Assistant preset" hint={run ? 'Pinned to this run' : undefined}>
      <select
        value={run?.preset || state.presetFor(mode)}
        disabled={!!run || !state.profile?.presets.length}
        onChange={e => state.setPreset(mode, e.target.value)}
      >
        {run ? (
          <option value={run.preset}>{presetLabel(run.preset)}</option>
        ) : (
          state.profile?.presets.map(preset => (
            <option key={preset} value={preset}>
              {presetLabel(preset)}
            </option>
          ))
        )}
      </select>
    </Field>
  );
}

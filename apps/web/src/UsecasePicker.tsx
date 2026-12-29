import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import type { Usecase } from './usecase';
import { Field } from './layout';

export function useControlledUsecases(api: PinApi, state: WorkspaceState) {
  const [all, setAll] = useState<Usecase[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [usecaseId, setUsecaseId] = useState('');
  const refresh = async () => setAll(await api.get<Usecase[]>('/usecases'));
  useEffect(() => {
    void refresh().then(
      () => setStatus('ready'),
      error => {
        setStatus('failed');
        state.setError(message(error));
      },
    );
  }, [api]);
  const approved = all.filter(item => item.status === 'approved' && item.classification === 'controlled-assistance');
  const selected = approved.some(item => item.id === usecaseId) ? usecaseId : approved[0]?.id;
  return { all, approved, usecaseId: selected, setUsecaseId, refresh, status };
}
export type ControlledUsecases = ReturnType<typeof useControlledUsecases>;

export function UsecasePicker({
  state,
  usecases,
  mode,
}: {
  state: WorkspaceState;
  usecases: ControlledUsecases;
  mode: 'documents' | 'apps';
}) {
  const run = state.detail?.run.mode === mode ? state.detail.run : undefined;
  const pinned = run && usecases.all.find(item => item.id === run.usecaseId && item.version === run.usecaseVersion);
  return (
    <Field
      label="Approved use case"
      hint={
        run
          ? 'Use case version pinned to this run'
          : usecases.approved.length
            ? 'Reviewers are assigned from the use case'
            : 'No approved controlled use case is available'
      }
    >
      <select
        value={run?.usecaseId || usecases.usecaseId || ''}
        disabled={!!run || !usecases.approved.length}
        onChange={e => usecases.setUsecaseId(e.target.value)}
      >
        {run ? (
          <option value={run.usecaseId}>
            {pinned?.name ?? run.usecaseId} (v{run.usecaseVersion})
          </option>
        ) : usecases.approved.length ? (
          usecases.approved.map(item => (
            <option key={item.id} value={item.id}>
              {item.name} (v{item.version})
            </option>
          ))
        ) : (
          <option value="">{usecases.status === 'loading' ? 'Loading…' : 'Unavailable'}</option>
        )}
      </select>
    </Field>
  );
}

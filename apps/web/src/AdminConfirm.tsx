import { useEffect, useRef, useState } from 'react';
import type { FreshProof } from '@pin/core';
import { adminPurpose, type AdminChange } from './adminChange';
import type { PinApi } from './api';
import { Reauth } from './Reauth';
import type { WorkspaceState } from './useWorkspace';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  change: AdminChange;
  onCancel: () => void;
  /** Runs after the server accepted the change. */
  onDone: () => Promise<void>;
}

/** Reason and confirmation for one administrator change. The confirmation is bound to this exact change. */
export function AdminConfirm({ api, state, change, onCancel, onDone }: Props) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const [purpose, setPurpose] = useState<string>();
  const panel = useRef<HTMLFormElement>(null);
  useEffect(() => void panel.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }), []);
  // The purpose includes a digest of the body, which the browser computes asynchronously.
  useEffect(() => {
    let current = true;
    void adminPurpose(change).then(value => current && setPurpose(value));
    return () => void (current = false);
  }, [change]);
  const ready = reason.trim().length >= 3 && !!proof && !!purpose && !state.busy;

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    let saved = false;
    await state.action(async () => {
      const result = await api.send(change.method, change.path, { ...change.body, reason, proof });
      saved = true;
      await onDone();
      change.onSaved?.(result);
    }, change.notice);
    // A spent ticket or a typed password is never reused; start over after any attempt.
    setProof(undefined);
    if (saved) onCancel();
  }

  return (
    <form ref={panel} className="admin-confirm" role="group" aria-label="Confirm change" onSubmit={confirm}>
      <strong>{change.label}</strong>
      <label>
        Reason for the change
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} placeholder="Why this changes" />
      </label>
      {purpose && <Reauth api={api} purpose={purpose} proof={proof} onProof={setProof} />}
      <div className="button-row">
        <button className="primary" disabled={!ready}>
          Confirm
        </button>
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

import { useEffect, useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { statusLabel } from './console/labels';
import { confirmHint } from './console/needs';
import { StatusBadge } from './console/StatusBadge';

interface BudgetStatus {
  ceilingUsd: number;
  totalLimitUsd: number;
  availableUsd: number;
  settledUsd: number;
  heldUsd: number;
  uncertainUsd: number;
  uncertainCount: number;
  reconciledUsd: number;
}
interface Reservation {
  id: string;
  runId: string;
  reservedUsd: number;
  actualUsd: number | null;
  status: string;
}
const usd = (value: number) => `$${value.toFixed(4)}`;

export function BudgetAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [budget, setBudget] = useState<BudgetStatus>();
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [selected, setSelected] = useState('');
  const [actual, setActual] = useState('');
  const [basis, setBasis] = useState('');
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const open = reservations.filter(item => item.status === 'uncertain' || item.status === 'held');
  const reconcileHint = !selected
    ? 'Choose a reservation to reconcile.'
    : actual === '' || Number(actual) < 0
      ? 'Enter the actual cost, zero or more.'
      : basis.trim().length < 3
        ? 'Say how you know the actual cost.'
        : confirmHint(reason, proof);
  useEffect(() => {
    void refresh();
  }, [api]);
  async function refresh() {
    try {
      setBudget(await api.get<BudgetStatus>('/budget'));
      setReservations(await api.get<Reservation[]>('/budget/reservations'));
    } catch (error) {
      state.setError(message(error));
    }
  }
  async function reconcile(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/budget/reservations/${selected}/reconcile`, {
        actualUsd: Number(actual),
        basis,
        reason,
        proof,
      });
      setSelected('');
      setActual('');
      setBasis('');
      setReason('');
      setProof(undefined);
      await refresh();
    }, 'Reservation reconciled. The administrator figure and basis are recorded in the Trail.');
  }
  return (
    <form className="section admin-form" onSubmit={reconcile}>
      <div className="section-heading">
        <h3>Hosted inference budget</h3>
        <span className="caption">
          Admission ceiling {budget ? usd(budget.ceilingUsd) : '…'} of {budget ? usd(budget.totalLimitUsd) : '…'}
        </span>
      </div>
      {budget && (
        <dl className="binding">
          <div>
            <dt>Settled</dt>
            <dd>{usd(budget.settledUsd)}</dd>
          </div>
          <div>
            <dt>Reconciled by an administrator</dt>
            <dd>{usd(budget.reconciledUsd)}</dd>
          </div>
          <div>
            <dt>Held for an active attempt</dt>
            <dd>{usd(budget.heldUsd)}</dd>
          </div>
          <div>
            <dt>Uncertain ({budget.uncertainCount})</dt>
            <dd>{usd(budget.uncertainUsd)}</dd>
          </div>
          <div>
            <dt>Available for admission</dt>
            <dd>{usd(budget.availableUsd)}</dd>
          </div>
        </dl>
      )}
      <p className="caption">
        Uncertain amounts keep counting against the ceiling until you record the actual cost from the provider
        dashboard.
      </p>
      {reservations.length > 0 && (
        <ul>
          {reservations.map(item => (
            <li key={item.id}>
              <code>{item.id.slice(0, 8)}</code> <StatusBadge value={item.status} /> reserved {usd(item.reservedUsd)}
              {item.actualUsd !== null && <> · actual {usd(item.actualUsd)}</>}
            </li>
          ))}
        </ul>
      )}
      {open.length > 0 ? (
        <>
          <label>
            Reservation
            <select value={selected} onChange={e => setSelected(e.target.value)} required>
              <option value="">Choose an uncertain reservation</option>
              {open.map(item => (
                <option key={item.id} value={item.id}>
                  {item.id.slice(0, 8)} · {statusLabel(item.status)} · reserved {usd(item.reservedUsd)}
                </option>
              ))}
            </select>
          </label>
          <div className="form-grid">
            <label>
              Actual cost (USD)
              <input
                type="number"
                min="0"
                step="0.0001"
                value={actual}
                onChange={e => setActual(e.target.value)}
                required
              />
            </label>
            <label>
              Basis
              <input
                value={basis}
                onChange={e => setBasis(e.target.value)}
                placeholder="For example: provider usage dashboard, date"
                minLength={3}
                required
              />
            </label>
          </div>
          <label>
            Reason
            <input
              value={reason}
              onChange={e => setReason(e.target.value)}
              minLength={3}
              required
              placeholder="Record how you verified the amount."
            />
          </label>
          <Reauth api={api} purpose={purposes.budgetReconcile(selected)} proof={proof} onProof={setProof} />
          <button
            className="primary"
            disabled={
              state.busy ||
              !selected ||
              actual === '' ||
              Number(actual) < 0 ||
              basis.trim().length < 3 ||
              reason.trim().length < 3 ||
              !proof
            }
          >
            Reconcile reservation
          </button>
          {reconcileHint && <span className="caption">{reconcileHint}</span>}
        </>
      ) : (
        <p className="caption">No uncertain or interrupted reservations need reconciliation.</p>
      )}
    </form>
  );
}

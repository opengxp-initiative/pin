import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { StatusBadge } from './console/StatusBadge';
import { time } from './ui';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';
import { canResend, resendChange, type Delivery } from './emailDelivery';

/**
 * Emails whose send may or may not have reached the mail server (the sending replica stopped). Pin never resends
 * them by itself, because a silent repeat is worse than a late one. A person decides, with a reason.
 */
export function UncertainEmail({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [rows, setRows] = useState<Delivery[]>();
  const [pending, setPending] = useState<AdminChange>();

  async function load() {
    try {
      setRows(await api.get<Delivery[]>('/admin/email/deliveries?status=uncertain'));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void load(), [api]);

  return (
    <>
      <section className="section admin-form" aria-label="Uncertain email deliveries">
        <div className="section-heading">
          <h3>Uncertain email deliveries</h3>
          <span className="caption">{rows ? rows.length : '…'}</span>
        </div>
        <p className="caption">
          When a sending server stops mid-send, Pin cannot know whether the message was delivered, so it marks it
          uncertain and does not retry. Check with the recipient if it matters; resending may deliver a second copy.
        </p>
        {rows?.length === 0 && <p className="caption">No uncertain deliveries. Nothing needs checking.</p>}
        {rows && rows.length > 0 && (
          <ul>
            {rows.map(row => (
              <li key={row.id}>
                {time(row.createdAt)} · {row.category} to {row.to} <StatusBadge value={row.status} />
                {row.error && <> · {row.error}</>}
                {row.resentAs ? (
                  <> · resent as {row.resentAs}</>
                ) : (
                  canResend(row) && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="text-button"
                        disabled={state.busy}
                        onClick={() => setPending(resendChange(row))}
                      >
                        Resend…
                      </button>
                    </>
                  )
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {pending && (
        <AdminConfirm
          key={pending.path}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={load}
        />
      )}
    </>
  );
}

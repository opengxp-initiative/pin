import type { AdminChange } from '../../adminChange';
import { day, usd } from '../../BudgetRows';
import type { PartProps } from './bundle';

const revoke = (path: string, label: string): AdminChange => ({
  method: 'DELETE',
  path,
  label,
  body: {},
  notice: 'Access revoked and recorded in the Trail.',
});

/** This period's budget, and the Macs and delegations that give standing access, each revocable. */
export function PersonAccess({ bundle: { person, budget, devices, delegations }, busy, onAsk }: PartProps) {
  return (
    <>
      <fieldset>
        <legend>Budget</legend>
        <dl className="detail-facts">
          <div>
            <dt>Personal cap</dt>
            <dd>{budget.capUsd === null ? 'No limit' : usd(budget.capUsd)}</dd>
          </div>
          <div>
            <dt>Settled</dt>
            <dd>{usd(budget.settledUsd)}</dd>
          </div>
          <div>
            <dt>Held</dt>
            <dd>{usd(budget.heldUsd)}</dd>
          </div>
          <div>
            <dt>Uncertain</dt>
            <dd>{usd(budget.uncertainUsd)}</dd>
          </div>
        </dl>
        <p className="caption">
          Period {day(budget.periodStart)} to {day(budget.periodEnd)} (UTC). Change caps on the Budgets page.
        </p>
      </fieldset>
      <fieldset>
        <legend>Paired Macs</legend>
        {devices.length === 0 && <p className="caption">No Mac is paired.</p>}
        <ul className="member-list">
          {devices.map(device => (
            <li key={device.id}>
              <span className="member-name">
                <strong>{device.name}</strong>
                <small>Paired {new Date(device.createdAt).toLocaleDateString()}</small>
              </span>
              <span className="member-action">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    onAsk(
                      revoke(
                        `/admin/devices/${encodeURIComponent(device.id)}`,
                        `Unpair ${person.name}’s Mac “${device.name}”. Its folder grants end too.`,
                      ),
                    )
                  }
                >
                  Unpair
                </button>
              </span>
            </li>
          ))}
        </ul>
      </fieldset>
      <fieldset>
        <legend>API delegations</legend>
        {delegations.length === 0 && <p className="caption">They have not given any app access to act for them.</p>}
        <ul className="member-list">
          {delegations.map(d => (
            <li key={d.id}>
              <span className="member-name">
                <strong>{d.clientName}</strong>
                <small>
                  {d.scopes.join(', ')} · until {new Date(d.expiresAt).toLocaleString()}
                </small>
              </span>
              <span className="member-action">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    onAsk(
                      revoke(
                        `/admin/delegations/${encodeURIComponent(d.id)}`,
                        `Revoke ${person.name}’s delegation to ${d.clientName}`,
                      ),
                    )
                  }
                >
                  Revoke
                </button>
              </span>
            </li>
          ))}
        </ul>
      </fieldset>
    </>
  );
}

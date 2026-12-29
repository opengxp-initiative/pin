import { useEffect, useState } from 'react';
import { AdminConfirm } from '../../AdminConfirm';
import type { AdminChange } from '../../adminChange';
import { message, type PinApi } from '../../api';
import type { WorkspaceState } from '../../useWorkspace';
import { PersonAccess } from './PersonAccess';
import { PersonAuthority } from './PersonAuthority';
import { PersonGroups } from './PersonGroups';
import { PersonHistory } from './PersonHistory';
import { PersonTeams } from './PersonTeams';
import { roleLabel, type Team } from './types';
import type { Bundle } from './bundle';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  id: string;
  full: boolean;
  openPage: (id: string) => void;
  canTeams: boolean;
  teams: Team[] | null;
  onBack: () => void;
  /** Tells the list to reload after a change. */
  onChanged: () => void;
}

/** One person: authority, teams, budget, standing access and recent changes, each editable where the viewer may. */
export function PersonDetail({ api, state, id, full, openPage, canTeams, teams, onBack, onChanged }: Props) {
  const [bundle, setBundle] = useState<Bundle>();
  const [pending, setPending] = useState<AdminChange>();
  const self = state.profile?.actor.id === id;

  async function refresh() {
    try {
      setBundle(await api.get<Bundle>(`/admin/people/${encodeURIComponent(id)}`));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void refresh(), [api, id]);

  if (!bundle)
    return (
      <>
        <BackLink onBack={onBack} />
        <div className="skeleton" role="status" aria-label="Loading person" />
      </>
    );
  const { person } = bundle;
  const props = { bundle, busy: state.busy, onAsk: setPending };
  return (
    <>
      <BackLink onBack={onBack} />
      <section className="section admin-form" aria-label={person.name}>
        <div className="section-heading">
          <div>
            <h3>{person.name}</h3>
            <span className="caption">
              {person.id} · {roleLabel(person.role)}
              {person.linked && ` · added from ${person.homeWorkspace}`}
            </span>
          </div>
          {person.active ? (
            <span className="status approved">Active</span>
          ) : (
            <span className="status">Deactivated</span>
          )}
        </div>
        {pending && (
          <AdminConfirm
            key={`${pending.method} ${pending.path}`}
            api={api}
            state={state}
            change={pending}
            onCancel={() => setPending(undefined)}
            onDone={async () => {
              await refresh();
              onChanged();
            }}
          />
        )}
        <Lifecycle {...props} self={self} />
        <PersonAuthority {...props} full={full} self={self} />
        <PersonGroups bundle={bundle} routes={state.profile?.modelRoutes} openPage={openPage} />
        <PersonTeams {...props} canEdit={canTeams} teams={teams} />
        <PersonAccess {...props} />
        <PersonHistory events={bundle.events} />
      </section>
    </>
  );
}

const BackLink = ({ onBack }: { onBack: () => void }) => (
  <button type="button" className="text-button back-link" onClick={onBack}>
    ← All people
  </button>
);

interface LifecycleProps {
  bundle: Bundle;
  busy: boolean;
  self: boolean;
  onAsk: (change: AdminChange) => void;
}

/** Switch a home account off or on; for a membership added from another workspace, end it. */
function Lifecycle({ bundle: { person }, busy, self, onAsk }: LifecycleProps) {
  const path = `/admin/members/${encodeURIComponent(person.id)}`;
  const ask = (change: AdminChange) => onAsk(change);
  const reason = self ? 'You cannot change your own account here.' : undefined;
  if (person.linked)
    return (
      <div className="detail-row">
        <span className="caption">
          Added from another workspace. Ending the membership ends their sessions here; their account stays.
        </span>
        <button
          type="button"
          className="secondary small"
          disabled={busy || self || !person.active}
          title={reason ?? (person.active ? undefined : 'This membership has already ended')}
          onClick={() =>
            ask({
              method: 'DELETE',
              path,
              label: `End ${person.name}’s membership. Their sessions here end and their schedules pause.`,
              body: {},
              notice: 'Membership ended and recorded in the Trail.',
            })
          }
        >
          End membership
        </button>
      </div>
    );
  const action = person.active ? 'deactivate' : 'reactivate';
  return (
    <div className="detail-row">
      <span className="caption">
        {person.scimManaged
          ? 'Provisioned by your identity provider through SCIM; change the account there.'
          : person.active
            ? 'Deactivating ends sessions, Macs, delegations and grants, pauses schedules and suspends other workspaces.'
            : 'Reactivating lets them sign in again. Revoked sessions and devices stay revoked.'}
      </span>
      <button
        type="button"
        className="secondary small"
        disabled={busy || self || person.scimManaged}
        title={reason ?? (person.scimManaged ? 'Managed by your identity provider' : undefined)}
        onClick={() =>
          ask({
            method: 'POST',
            path: `${path}/${action}`,
            label: person.active ? `Deactivate ${person.name}` : `Reactivate ${person.name}`,
            body: {},
            notice: `Person ${action}d and recorded in the Trail.`,
          })
        }
      >
        {person.active ? 'Deactivate' : 'Reactivate'}
      </button>
    </div>
  );
}

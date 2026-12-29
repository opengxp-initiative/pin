import { useEffect, useRef, useState } from 'react';
import { message } from '../../api';
import { AdminConfirm } from '../../AdminConfirm';
import type { AdminChange } from '../../adminChange';
import type { PageProps } from '../pages';
import { GrantsEditor } from './GrantsEditor';
import { GroupMembers } from './GroupMembers';
import { RulesEditor } from './RulesEditor';
import { hasRules } from './rules';
import { deleteChange, renameChange, sourceLabel, type GroupDetailView, type GroupMember } from './groupModel';

const memberPage = 50;

/** One group: what it grants, who is in it, and (for groups made here) its name and deletion. */
export function GroupDetail({ api, state, id, onBack }: PageProps & { id: string; onBack: () => void }) {
  const [group, setGroup] = useState<GroupDetailView>();
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [next, setNext] = useState<string>();
  const [pending, setPending] = useState<AdminChange>();
  const [name, setName] = useState('');
  const [memberQuery, setMemberQuery] = useState('');
  const latest = useRef(0);
  const actor = state.profile?.actor;
  const full = actor?.role === 'admin';

  async function load(cursor?: string, query = memberQuery) {
    const params = new URLSearchParams({ limit: String(memberPage), ...(cursor && { cursor }) });
    if (query) params.set('memberQuery', query);
    const ticket = ++latest.current;
    try {
      const view = await api.get<GroupDetailView>(`/admin/groups/${encodeURIComponent(id)}?${params}`);
      if (ticket !== latest.current) return;
      setGroup(view);
      setMembers(current => (cursor ? [...current, ...view.members.items] : view.members.items));
      setNext(view.members.next);
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void load(), [api, id]);
  useEffect(() => setName(group?.name ?? ''), [group?.name]);
  const search = (query: string) => {
    setMemberQuery(query);
    void load(undefined, query);
  };

  if (!group) return <div className="skeleton" role="status" aria-label="Loading group" />;
  const manual = group.source === 'manual';
  // The server enforces this too; the page only explains it.
  const areaGroup = group.grants.adminAreas.length > 0;
  const locked = !full && areaGroup;
  const member = group.viewerIsMember;
  const models = full || Boolean(actor?.adminAreas?.includes('models'));
  const rulesWhy = !models
    ? 'Only a full administrator or a models administrator changes these rules.'
    : member && !full
      ? 'You belong to this group, so another administrator changes its rules.'
      : undefined;
  const membersWhy =
    hasRules(group.policy) && !models
      ? 'This group sets model and tool rules; changing its members needs the models area.'
      : undefined;

  return (
    <section className="section admin-form groups" aria-label={`Group ${group.name}`}>
      <button type="button" className="text-button groups-back" onClick={onBack}>
        All groups
      </button>
      <div className="section-heading">
        <h3>{group.name}</h3>
        <span className={`group-source ${group.source}`}>{sourceLabel(group.source)}</span>
      </div>
      <p className="caption">
        {manual
          ? 'Made in Pin. Administrators choose its members and what it grants.'
          : 'Its name and members come from your identity provider. You choose here what it grants.'}
        {locked && ' It grants administration areas, so only a full administrator can change it.'}
      </p>
      {pending && (
        <AdminConfirm
          key={pending.label}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={() => load()}
        />
      )}
      <GrantsEditor
        group={group}
        full={full}
        locked={locked}
        member={member && !full}
        busy={state.busy}
        onSave={setPending}
      />
      <RulesEditor
        api={api}
        group={group}
        routes={state.profile?.modelRoutes}
        why={rulesWhy}
        busy={state.busy}
        onError={state.setError}
        onSave={setPending}
      />
      <GroupMembers
        api={api}
        group={group}
        members={members}
        query={memberQuery}
        hasMore={!!next}
        editable={manual && !locked && !membersWhy}
        why={membersWhy}
        self={full ? undefined : actor?.id}
        busy={state.busy}
        onSearch={search}
        onMore={() => void load(next)}
        onChange={setPending}
      />
      {manual && !locked && (
        <fieldset>
          <legend>Name and deletion</legend>
          <div className="groups-create">
            <input value={name} onChange={e => setName(e.target.value)} aria-label="Group name" maxLength={120} />
            <button
              type="button"
              className="secondary"
              disabled={state.busy || !name.trim() || name.trim() === group.name}
              onClick={() => setPending(renameChange(group, name.trim()))}
            >
              Rename…
            </button>
          </div>
          <button
            type="button"
            className="text-button danger"
            disabled={state.busy}
            onClick={() => setPending(deleteChange(group, onBack))}
          >
            Delete group…
          </button>
          <p className="caption">Deleting removes its grants from everyone in it. The record stays in the Trail.</p>
        </fieldset>
      )}
    </section>
  );
}

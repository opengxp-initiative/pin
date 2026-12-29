import { useEffect, useState, type ReactNode } from 'react';
import { AdminConfirm } from '../../AdminConfirm';
import type { AdminChange } from '../../adminChange';
import { message, type Policy } from '../../api';
import type { PageProps } from '../pages';
import { mergePolicy } from './policyFields';
import './policy.css';

interface Props extends PageProps {
  /** Names the page in the confirmation, such as "model access". */
  name: string;
  /** The only policy fields this page edits. */
  fields: (keyof Policy)[];
  /** What is missing before the page can be saved, in plain words. */
  missing?: (draft: Policy) => string | undefined;
  /** What this page's setting is for; the page header is above this panel. */
  heading: string;
  children: (draft: Policy, change: (own: Partial<Policy>) => void) => ReactNode;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Loads the latest policy, edits only this page's fields and saves the whole policy with a confirmation. */
export function PolicyPage({ api, state, name, fields, missing, heading, children }: Props) {
  const [latest, setLatest] = useState<Policy>();
  const [draft, setDraft] = useState<Policy>();
  const [pending, setPending] = useState<AdminChange>();
  const conflict = /policy changed/i.test(state.error);

  function load() {
    state.setError('');
    void api
      .get<Policy>('/policy')
      .then(value => {
        setLatest(value);
        setDraft(value);
      })
      .catch(error => state.setError(message(error)));
  }
  useEffect(load, [api]);

  if (!latest || !draft) return <div className="skeleton" role="status" aria-label="Loading policy" />;
  const dirty = fields.some(field => !same(draft[field], latest[field]));
  const lacking = missing?.(draft);
  const hint = lacking ?? (dirty ? undefined : 'Nothing has changed yet.');
  const own = Object.fromEntries(fields.map(field => [field, draft[field]])) as Partial<Policy>;

  function save(event: React.FormEvent) {
    event.preventDefault();
    setPending({
      method: 'PUT',
      path: '/policy',
      label: `Save ${name} (policy version ${latest!.version + 1})`,
      body: mergePolicy(latest!, own) as unknown as Record<string, unknown>,
      notice: 'Policy saved as a new version. Earlier run records are not rewritten.',
      onSaved: result => {
        setLatest(result as Policy);
        setDraft(result as Policy);
      },
    });
  }
  return (
    <>
      <form className="section admin-form policy-form" onSubmit={save}>
        <div className="section-heading">
          <h3>{heading}</h3>
          <span className="caption">Policy version {latest.version}</span>
        </div>
        {children(draft, patch => {
          setDraft({ ...draft, ...patch });
          // The confirmation below holds a snapshot: an edit withdraws it, so what is confirmed is what the form shows.
          setPending(undefined);
        })}
        {conflict && (
          <p className="callout" role="alert">
            Someone changed the policy; reload to continue.{' '}
            <button type="button" className="text-button" onClick={load}>
              Reload
            </button>
          </p>
        )}
        <div className="policy-save">
          <button className="primary" disabled={state.busy || !dirty || !!lacking}>
            Save…
          </button>
          {hint && <span className="caption">{hint}</span>}
        </div>
      </form>
      {pending && (
        <AdminConfirm
          key={pending.label}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={async () => undefined}
        />
      )}
    </>
  );
}

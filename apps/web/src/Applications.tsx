import { useEffect, useState } from 'react';
import { type PinApi, message, textBase64 } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Icon, Json } from './ui';
import { ControlBar, Field, PageLead, Section } from './layout';
import { Review } from './Review';
import { ControlledControls } from './ControlledControls';
import { UsecasePicker, useControlledUsecases } from './UsecasePicker';
import { usePrefill } from './quick/prefill';
import { ModelPicker } from './ModelPicker';
interface FixtureRecord {
  id: string;
  title: string;
  status: string;
  revision: number;
  digest: string;
  content: string;
}
export function Applications({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [records, setRecords] = useState<FixtureRecord[]>([]);
  const [recordId, setRecordId] = useState('SYN-001');
  const [lookup, setLookup] = useState<unknown>();
  const [browser, setBrowser] = useState<unknown>();
  const [draft, setDraft] = useState(
    'Synthetic training checklist reviewed by Demo Quality Team.\n\nTraining objective, procedure revision, and review date are recorded.',
  );
  usePrefill('apps', setDraft);
  const usecases = useControlledUsecases(api, state);
  const detail = state.detail?.run.mode === 'apps' ? state.detail : undefined;
  useEffect(() => {
    void api
      .get<FixtureRecord[]>('/fixture/records')
      .then(setRecords)
      .catch(error => state.setError(message(error)));
  }, [api]);
  async function ensureRun() {
    if (detail) return detail.run.id;
    const id = await state.createRun(
      'apps',
      'Inspect a synthetic application record and prepare a reviewed change.',
      usecases.usecaseId,
    );
    if (!id) throw new Error('Application run could not be created.');
    return id;
  }
  async function inspect(kind: 'lookup' | 'browser') {
    await state.action(
      async () => {
        const id = await ensureRun();
        const result = await api.post(`/runs/${id}/apps/${kind}`, kind === 'lookup' ? { recordId } : {});
        if (kind === 'lookup') {
          setLookup(result);
          setRecords(current => current.map(record => (record.id === recordId ? (result as FixtureRecord) : record)));
        } else setBrowser(result);
        await state.refreshDetail(id);
      },
      `${kind === 'lookup' ? 'Application lookup' : 'Isolated browser read'} retained in the run record.`,
    );
  }
  async function propose() {
    await state.action(async () => {
      const id = await ensureRun();
      const record = await api.post<FixtureRecord>(`/runs/${id}/apps/lookup`, { recordId });
      setLookup(record);
      await api.post(`/runs/${id}/proposals`, {
        kind: 'fixture',
        destination: recordId,
        destinationDigest: record.digest,
        destinationContent: textBase64(record.content),
        content: draft,
        sourceIds: [],
      });
      await state.refreshDetail(id);
    }, 'Application change prepared. A reviewer must approve its exact payload before dispatch.');
  }
  return (
    <section>
      <PageLead actions={<span className="status">Synthetic fixture</span>}>
        Read first, review before acting. A scoped connector and isolated browser connect to the synthetic fixture
        application.
      </PageLead>
      <details className="work-options">
        <summary>App run settings</summary>
        <ControlBar>
          <UsecasePicker state={state} usecases={usecases} mode="apps" />
          <ControlledControls state={state} mode="apps" />
          <ModelPicker state={state} section="apps" />
        </ControlBar>
      </details>
      <Section title="Connected application" aside={<span className="caption">Fixed allowed destination</span>}>
        <div className="connection">
          <span className="empty-icon">
            <Icon name="apps" size={20} />
          </span>
          <div>
            <strong>Training records</strong>
            <p>Demonstrates real API reads and reviewed writes against synthetic records.</p>
          </div>
        </div>
        <div className="control-bar">
          <Field label="Record" hint="">
            <select
              value={recordId}
              onChange={e => {
                setRecordId(e.target.value);
              }}
            >
              {records.length ? (
                records.map(record => (
                  <option key={record.id} value={record.id}>
                    {record.id} · {record.title}
                  </option>
                ))
              ) : (
                <option>SYN-001</option>
              )}
            </select>
          </Field>
          <div className="button-row control-actions">
            <button className="primary" disabled={state.busy} onClick={() => void inspect('lookup')}>
              Look up record
              <Icon name="arrow" size={15} />
            </button>
            <button className="secondary" disabled={state.busy} onClick={() => void inspect('browser')}>
              Read in isolated browser
            </button>
          </div>
        </div>
      </Section>
      {lookup != null && (
        <Section title="Retained connector result">
          <Json value={lookup} />
        </Section>
      )}
      {browser != null && (
        <Section title="Retained browser result">
          <Json value={browser} />
        </Section>
      )}
      <Section eyebrow="Prepare an action" title="Propose a record update">
        <Field label="Proposed record content" wide>
          <textarea rows={5} value={draft} onChange={e => setDraft(e.target.value)} />
        </Field>
        <p className="caption">
          The current record revision is bound to the proposal. The fixture marks a successful update as reviewed. A
          changed destination requires a fresh review.
        </p>
        <button
          className="primary"
          disabled={state.busy || !records.length || !draft.trim()}
          onClick={() => void propose()}
        >
          Prepare review proposal
        </button>
      </Section>
      {detail?.proposals.map(proposal => (
        <Review key={proposal.id} proposal={proposal} api={api} state={state} />
      ))}
    </section>
  );
}

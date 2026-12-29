import { useEffect, useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Status } from './ui';
import { provenanceLabel } from './console/labels';
import { ModelProposal } from './ModelProposal';
import { LimitFields, LimitRows, draftOf, limitsBody, type Limits } from './ModelLimits';

export interface ModelEntry extends Limits {
  route: string;
  version: number;
  status: string;
  current: boolean;
  revisionId: string;
  modelId: string;
  endpoint: string;
  providerProfile: string;
  location: string;
  trust: string;
  provenanceKind: string;
  provenance: string;
  dataLocation: string;
  credentialRef: string | null;
  configuredItemId?: string;
  weightsDigest: string | null;
  tokenizerDigest: string | null;
  engine: string | null;
  quantization: string | null;
  hardwareClass: string | null;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  proposedBy: string;
  decidedBy?: string;
  decisionReason?: string;
}
interface Props {
  api: PinApi;
  state: WorkspaceState;
  refresh: () => Promise<void>;
}
/** Change control for one revision: approved controlled use cases bound to its route and what they still await. */
interface ChangeControl {
  route: string;
  version: number;
  bound: string[];
  awaiting: { usecaseName: string; usecaseVersion: number; testsetName: string; missing: string }[];
}

function canDecide(state: WorkspaceState, entry: ModelEntry) {
  const actor = state.profile?.actor;
  if (!actor || !(actor.role === 'admin' || actor.scopes.includes('gates:decide'))) return false;
  return entry.status === 'proposed' ? actor.id !== entry.proposedBy : entry.current;
}

export function ModelRegistry({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [entries, setEntries] = useState<ModelEntry[]>([]);
  const [controls, setControls] = useState<ChangeControl[]>([]);
  const load = async () => {
    const [registry, changes] = await Promise.all([
      api.get<ModelEntry[]>('/models/registry'),
      api.get<ChangeControl[]>('/models/change-control'),
    ]);
    setEntries(registry);
    setControls(changes);
  };
  async function refresh() {
    await load();
    await state.refreshProfile();
  }
  useEffect(() => {
    void load().catch(error => state.setError(message(error)));
  }, [api]);
  return (
    <>
      <section className="section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Egress and provenance</span>
            <h3>Model registry</h3>
          </div>
          <button className="secondary" disabled={state.busy} onClick={() => void state.action(refresh)}>
            Refresh registry
          </button>
        </div>
        <p className="caption">
          When you need this: before anyone can use a new model, it is recorded here and approved by a second person.
        </p>
        <p className="caption">
          Only the approved version of a route can receive prompts. Local-only policy accepts company-private,
          operator-attested routes. Endpoints are recorded, not contacted, at registration.
        </p>
        {!entries.length && <p className="caption">No models registered yet. Propose one below.</p>}
        {entries.map(entry => (
          <ModelRow
            key={entry.revisionId}
            api={api}
            state={state}
            entry={entry}
            refresh={refresh}
            control={controls.find(c => c.route === entry.route && c.version === entry.version)}
          />
        ))}
      </section>
      <ModelProposal api={api} state={state} refresh={refresh} />
    </>
  );
}

function ModelRow({ api, state, entry, refresh, control }: Props & { entry: ModelEntry; control?: ChangeControl }) {
  return (
    <details className="usecase-row">
      <summary>
        <strong>{entry.route}</strong>
        <span className="caption">
          v{entry.version} · {entry.location} · {entry.trust}
        </span>
        <Status value={entry.status} />
      </summary>
      <dl className="binding">
        <div>
          <dt>Model identifier</dt>
          <dd>{entry.modelId}</dd>
        </div>
        <div>
          <dt>Endpoint</dt>
          <dd className="mono">{entry.endpoint}</dd>
        </div>
        <div>
          <dt>Provenance ({provenanceLabel(entry.provenanceKind)})</dt>
          <dd>{entry.provenance}</dd>
        </div>
        <div>
          <dt>Data location</dt>
          <dd>{entry.dataLocation}</dd>
        </div>
        <div>
          <dt>Credential reference</dt>
          <dd>{entry.credentialRef ?? 'none'}</dd>
        </div>
        <div>
          <dt>Price per million tokens (in / out)</dt>
          <dd>
            {entry.location === 'hosted'
              ? `$${entry.inputPricePerMillion} / $${entry.outputPricePerMillion}`
              : 'not charged'}
          </dd>
        </div>
        <LimitRows limits={entry} />
        {['configuredItemId', 'weightsDigest', 'tokenizerDigest', 'engine', 'quantization', 'hardwareClass'].map(
          field =>
            entry[field as keyof ModelEntry] ? (
              <div key={field}>
                <dt>{field}</dt>
                <dd className="mono">{String(entry[field as keyof ModelEntry])}</dd>
              </div>
            ) : null,
        )}
        <div>
          <dt>Proposed by</dt>
          <dd>{entry.proposedBy}</dd>
        </div>
        {entry.decidedBy && (
          <div>
            <dt>Decided by</dt>
            <dd>{entry.decidedBy}</dd>
          </div>
        )}
      </dl>
      {entry.decisionReason && <p className="caption">Decision reason: {entry.decisionReason}</p>}
      {control && <ChangeControlNote control={control} />}
      {canDecide(state, entry) && <ModelDecision api={api} state={state} entry={entry} refresh={refresh} />}
      {entry.current && <ModelRevision api={api} state={state} entry={entry} refresh={refresh} />}
    </details>
  );
}

function ModelDecision({ api, state, entry, refresh }: Props & { entry: ModelEntry }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const revoking = entry.status === 'approved';
  async function decide(decision: 'approve' | 'reject' | 'revoke') {
    await state.action(
      async () => {
        await api.post(`/models/${entry.route}/decision`, {
          decision,
          expectedVersion: entry.version,
          reason,
          proof,
        });
        await refresh();
        setReason('');
      },
      decision === 'approve'
        ? 'Model route version approved.'
        : decision === 'reject'
          ? 'Model route version rejected.'
          : 'Model route revoked. Dispatch has stopped.',
    );
    setProof(undefined);
  }
  const blocked = state.busy || reason.length < 3 || !proof;
  return (
    <form className="admin-form" onSubmit={event => event.preventDefault()}>
      <span className="eyebrow">{revoking ? 'Revoke this approved version' : 'Independent decision'}</span>
      <label>
        Decision reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.modelDecide(entry.route, entry.version)} proof={proof} onProof={setProof} />
      <div className="button-row">
        {revoking ? (
          <button type="button" className="secondary" disabled={blocked} onClick={() => void decide('revoke')}>
            Revoke route
          </button>
        ) : (
          <>
            <button type="button" className="primary" disabled={blocked} onClick={() => void decide('approve')}>
              Approve version
            </button>
            <button type="button" className="secondary" disabled={blocked} onClick={() => void decide('reject')}>
              Reject version
            </button>
          </>
        )}
      </div>
    </form>
  );
}

function ModelRevision({ api, state, entry, refresh }: Props & { entry: ModelEntry }) {
  const [modelId, setModelId] = useState(entry.modelId);
  const [endpoint, setEndpoint] = useState(entry.endpoint);
  const [provenance, setProvenance] = useState(entry.provenance);
  const [limits, setLimits] = useState(draftOf(entry));
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      const body = { modelId, endpoint, provenance, ...limitsBody(limits), reason, proof };
      await api.post(`/models/${entry.route}/revisions`, body);
      await refresh();
      setReason('');
    }, 'New version proposed. The approved version stays in force until a second person approves it.');
    setProof(undefined);
  }
  return (
    <form className="admin-form" onSubmit={submit}>
      <span className="eyebrow">Propose a revision</span>
      <label>
        Model identifier
        <input value={modelId} onChange={e => setModelId(e.target.value)} required />
      </label>
      <label>
        Endpoint
        <input value={endpoint} onChange={e => setEndpoint(e.target.value)} required />
      </label>
      <label>
        Provenance
        <textarea
          value={provenance}
          onChange={e => setProvenance(e.target.value)}
          rows={2}
          minLength={10}
          maxLength={2000}
          required
        />
      </label>
      <LimitFields draft={limits} onChange={setLimits} />
      <label>
        Change reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.modelRevise(entry.route)} proof={proof} onProof={setProof} />
      <button className="secondary" disabled={state.busy || !proof}>
        Propose new version
      </button>
    </form>
  );
}

function ChangeControlNote({ control }: { control: ChangeControl }) {
  if (!control.bound.length) return null;
  if (!control.awaiting.length)
    return <p className="caption">Qualified for: {control.bound.join(', ')} (reviewed passing results).</p>;
  const items = control.awaiting.map(a => `${a.usecaseName} v${a.usecaseVersion} › ${a.testsetName} (${a.missing})`);
  return <p className="callout">Awaiting test results for: {items.join(', ')}.</p>;
}

import { useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { LimitFields, limitDefaults, limitsBody } from './ModelLimits';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  refresh: () => Promise<void>;
}

const blank = {
  route: '',
  modelId: '',
  endpoint: '',
  location: 'company-private',
  trust: 'operator-attested',
  provenanceKind: 'mutable-alias',
  providerProfile: 'openai-compatible',
  provenance: '',
  dataLocation: '',
  credentialRef: '',
  inputPricePerMillion: '',
  outputPricePerMillion: '',
  configuredItemId: '',
  weightsDigest: '',
  engine: '',
  quantization: '',
  hardwareClass: '',
  reason: '',
};

export function ModelProposal({ api, state, refresh }: Props) {
  const [form, setForm] = useState(blank);
  const [limits, setLimits] = useState(limitDefaults);
  const [proof, setProof] = useState<FreshProof>();
  const set =
    (field: keyof typeof blank) =>
    (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setForm({ ...form, [field]: event.target.value });
  const hosted = form.location === 'hosted';
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const body: Record<string, unknown> = { ...form, ...limitsBody(limits), proof };
    for (const key of ['credentialRef', 'configuredItemId', 'weightsDigest', 'engine', 'quantization', 'hardwareClass'])
      if (!form[key as keyof typeof blank]) delete body[key];
    if (form.location !== 'company-private') delete body.configuredItemId;
    if (hosted) {
      body.inputPricePerMillion = Number(form.inputPricePerMillion);
      body.outputPricePerMillion = Number(form.outputPricePerMillion);
    } else {
      delete body.inputPricePerMillion;
      delete body.outputPricePerMillion;
    }
    await state.action(async () => {
      await api.post('/models', body);
      await refresh();
      setForm(blank);
      setLimits(limitDefaults);
    }, 'Model route proposed. A different person must approve it before it can receive prompts.');
    setProof(undefined);
  }
  return (
    <form className="section admin-form" onSubmit={submit}>
      <h3>Propose a model route</h3>
      <div className="form-grid">
        <label>
          Route key
          <input
            value={form.route}
            onChange={set('route')}
            pattern="[a-z][a-z0-9-]{1,39}"
            required
            placeholder="spark-default"
          />
        </label>
        <label>
          Model identifier sent to the endpoint
          <input value={form.modelId} onChange={set('modelId')} required />
        </label>
      </div>
      <label>
        Endpoint
        <input
          value={form.endpoint}
          onChange={set('endpoint')}
          required
          placeholder="https://… (no credentials, query or fragment)"
        />
      </label>
      <div className="form-grid">
        <label>
          Location
          <select value={form.location} onChange={set('location')}>
            <option value="company-private">Company-private</option>
            <option value="hosted">Hosted provider</option>
          </select>
        </label>
        <label>
          Trust
          <select value={form.trust} onChange={set('trust')}>
            <option value="operator-attested">Operator-attested</option>
            <option value="provider-contract">Provider contract</option>
            <option value="none">None</option>
          </select>
        </label>
        <label>
          Provenance kind
          <select value={form.provenanceKind} onChange={set('provenanceKind')}>
            <option value="owned-artifact">Owned artifact</option>
            <option value="provider-snapshot">Provider snapshot</option>
            <option value="mutable-alias">Mutable alias</option>
          </select>
        </label>
        <label>
          Provider profile
          <select value={form.providerProfile} onChange={set('providerProfile')}>
            <option value="openai-compatible">OpenAI-compatible</option>
            <option value="deepseek">DeepSeek</option>
          </select>
        </label>
      </div>
      <label>
        Provenance statement, including what is not attested
        <textarea
          value={form.provenance}
          onChange={set('provenance')}
          rows={3}
          minLength={10}
          maxLength={2000}
          required
        />
      </label>
      <label>
        Data location
        <input
          value={form.dataLocation}
          onChange={set('dataLocation')}
          minLength={3}
          required
          placeholder="Where prompts are processed and retained"
        />
      </label>
      <div className="form-grid">
        {form.location === 'company-private' && (
          <label>
            Expected Tap configured item (optional)
            <input
              value={form.configuredItemId}
              onChange={set('configuredItemId')}
              placeholder="sha256:…"
              pattern="sha256:[0-9a-f]{64}"
            />
            <span className="caption">
              When set, Pin refuses output if the node reports a different item or omits its ID.
            </span>
          </label>
        )}
        <label>
          Weights digest (optional)
          <input value={form.weightsDigest} onChange={set('weightsDigest')} />
        </label>
        <label>
          Engine (optional)
          <input value={form.engine} onChange={set('engine')} />
        </label>
        <label>
          Quantization (optional)
          <input value={form.quantization} onChange={set('quantization')} />
        </label>
        <label>
          Hardware class (optional)
          <input value={form.hardwareClass} onChange={set('hardwareClass')} />
        </label>
      </div>
      <p className="caption">
        Token limits from the served model&apos;s documentation. Budget reservations price the output cap as the worst
        case; inputs over the input limit are refused, never cut.
      </p>
      <LimitFields draft={limits} onChange={setLimits} />
      <label>
        Credential reference (secret name, not the secret)
        <input value={form.credentialRef} onChange={set('credentialRef')} pattern="[a-z][a-z0-9-]{1,39}" />
      </label>
      {hosted && (
        <div className="form-grid">
          <label>
            Input USD per million tokens
            <input
              type="number"
              min="0"
              step="any"
              value={form.inputPricePerMillion}
              onChange={set('inputPricePerMillion')}
              required
            />
          </label>
          <label>
            Output USD per million tokens
            <input
              type="number"
              min="0"
              step="any"
              value={form.outputPricePerMillion}
              onChange={set('outputPricePerMillion')}
              required
            />
          </label>
        </div>
      )}
      <label>
        Proposal reason
        <input value={form.reason} onChange={set('reason')} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.modelPropose()} proof={proof} onProof={setProof} />
      <button className="primary" disabled={state.busy || !proof}>
        Propose model route
      </button>
      {!proof && <span className="caption">Confirm with your password or sign-in first.</span>}
    </form>
  );
}

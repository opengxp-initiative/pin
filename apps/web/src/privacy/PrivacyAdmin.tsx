import { useEffect, useState } from 'react';
import type { Action, Kind, Rules } from '@pin/privacy';
import type { PinApi } from '../api';
import { Reauth } from '../Reauth';
import { purposes, type FreshProof } from '@pin/core';
import type { WorkspaceState } from '../useWorkspace';
import { PrivacyGlossary, PrivacyPatterns } from './PrivacyLists';
import { PrivacyTester } from './PrivacyTester';
import { ChatPolicyEditor } from './ChatPolicyEditor';
import '../console/policy/policy.css';
import './privacy.css';

interface Stored {
  companyAvailable?: boolean;
  remoteServices?: { id: string; label: string }[];
  version: number;
  rules: Rules;
}

const actions: Action[] = ['allow', 'warn', 'mask', 'block'];
const profiles = [
  ['ordinary', 'Ordinary (chat, ad-hoc agents)'],
  ['controlled', 'Controlled (documents, apps)'],
] as const;
const kinds: [Kind, string][] = [
  ['email', 'Email addresses'],
  ['phone', 'Phone numbers'],
  ['iban', 'IBAN'],
  ['card', 'Card numbers'],
  ['tax-id', 'German tax ID'],
  ['social-security', 'Social security no.'],
  ['birth-date', 'Dates of birth'],
  ['address', 'Postal addresses'],
  ['person', 'Person names'],
  ['organization', 'Organizations (model)'],
  ['subject-id', 'Subject IDs'],
  ['batch', 'Batch numbers'],
];

// Admins and the privacy role maintain what the screening treats as sensitive. Members never see the plaintext.
export function PrivacyAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [stored, setStored] = useState<Stored>();
  const [rules, setRules] = useState<Rules>();
  const [denied, setDenied] = useState(false);
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  useEffect(() => {
    api
      .get<Stored>('/privacy/screening')
      .then(value => {
        setStored(value);
        setRules(value.rules);
      })
      .catch(() => setDenied(true));
  }, [api]);
  if (denied || !rules || !stored) return null;
  const set = (patch: Partial<Rules>) => setRules({ ...rules, ...patch });
  const dirty = JSON.stringify(rules) !== JSON.stringify(stored.rules);
  const lacking = !dirty
    ? 'Change a rule first.'
    : reason.trim().length < 3
      ? 'Enter a reason for the change.'
      : !proof
        ? 'Confirm with your password or sign-in first.'
        : '';

  async function save(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      const saved = await api.put<Stored>('/privacy/screening', {
        rules: { ...rules, version: undefined, hashedTerms: undefined },
        reason,
        proof,
        expectedVersion: stored!.version,
      });
      setStored(saved);
      setRules(saved.rules);
      setReason('');
    }, 'Privacy screening rules saved as a new version. The change is recorded in the Trail without any term text.');
    setProof(undefined);
  }
  return (
    <form className="section admin-form" onSubmit={save}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">Privacy screening · version {stored.version}</span>
          <h3>Personal data and confidential terms</h3>
        </div>
      </div>
      <p className="caption">
        Chat and Quick Prompt share these settings. Detected chat credentials always require masking or blocking. The
        server applies these workspace rules to the submitted text. Patterns and glossary terms can miss sensitive
        details.
      </p>
      <ChatPolicyEditor
        rules={rules}
        set={set}
        available={!!stored.companyAvailable}
        services={stored.remoteServices ?? []}
        admin={state.profile?.actor?.role === 'admin'}
      />
      <PolicyMatrix rules={rules} set={set} />
      <DetectorTable rules={rules} set={set} />
      <PrivacyGlossary rules={rules} set={set} />
      <PrivacyPatterns rules={rules} set={set} />
      <PrivacyTester rules={rules} />
      <div className="form-grid">
        <label>
          Reason for the change
          <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
        </label>
        <Reauth api={api} purpose={purposes.privacyScreening()} proof={proof} onProof={setProof} />
      </div>
      <div className="policy-save">
        <button className="primary" disabled={!!lacking || state.busy}>
          Save new version
        </button>
        {lacking && <span className="caption">{lacking}</span>}
      </div>
    </form>
  );
}

function PolicyMatrix({ rules, set }: { rules: Rules; set: (patch: Partial<Rules>) => void }) {
  const change = (profile: 'ordinary' | 'controlled', location: 'hosted' | 'private', value: Action) =>
    set({
      policy: {
        ...rules.policy,
        matrix: { ...rules.policy.matrix, [profile]: { ...rules.policy.matrix[profile], [location]: value } },
      },
    });
  return (
    <div className="privacy-matrix" role="group" aria-label="Policy by profile and route location">
      <span className="eyebrow">Policy by profile and route</span>
      <table>
        <thead>
          <tr>
            <th />
            <th>Hosted model</th>
            <th>Private / company model</th>
          </tr>
        </thead>
        <tbody>
          {profiles.map(([profile, label]) => (
            <tr key={profile}>
              <th>{label}</th>
              {(['hosted', 'private'] as const).map(location => (
                <td key={location}>
                  <select
                    aria-label={`${label}, ${location}`}
                    value={rules.policy.matrix[profile][location]}
                    onChange={e => change(profile, location, e.target.value as Action)}
                  >
                    {actions.map(a => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <label className="privacy-check">
        <input
          type="checkbox"
          checked={rules.policy.strictPrivate}
          onChange={e => set({ policy: { ...rules.policy, strictPrivate: e.target.checked } })}
        />
        Apply glossary mask and block actions on private models too
      </label>
    </div>
  );
}

function DetectorTable({ rules, set }: { rules: Rules; set: (patch: Partial<Rules>) => void }) {
  return (
    <div className="privacy-detectors" role="group" aria-label="Built-in detectors">
      <span className="eyebrow">Built-in detectors</span>
      <table>
        <thead>
          <tr>
            <th>Detector</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {kinds.map(([kind, label]) => (
            <tr key={kind}>
              <th scope="row">{label}</th>
              <td>
                <select
                  aria-label={label}
                  value={rules.kindActions[kind] ?? 'warn'}
                  onChange={e => set({ kindActions: { ...rules.kindActions, [kind]: e.target.value as Action } })}
                >
                  {actions.map(a => (
                    <option key={a}>{a}</option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

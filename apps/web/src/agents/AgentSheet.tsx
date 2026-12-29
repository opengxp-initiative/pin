import { useState } from 'react';
import { message, type PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Check, Field, Form } from '../settings/Form';
import { describeRoute, routeOptions } from '../models';
import { Icon } from '../ui';
import { Reauth } from '../Reauth';
import { ModalBackdrop } from '../modal';
import { purposes } from '@pin/core';
import {
  INSTRUCTIONS_MAX,
  allowedTools,
  blankDraft,
  draftFromEntry,
  draftPayload,
  outputCapMax,
  OUTPUT_CAP_MIN,
  routeCap,
  validateDraft,
  type AgentMode,
  type Draft,
  type DraftField,
  type Memory,
} from './draft';
import { toolLabels } from './types';
import type { SheetTarget } from './useAgentsUi';
import '../settings/settings.css';
import './agent-sheet.css';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  target: SheetTarget;
  onClose: () => void;
  /** Called once the server has recorded the proposal, so the page can show it under My drafts. */
  onSubmitted: () => Promise<void>;
}

/** HIG sheet for proposing an agent, or revising one the caller proposed. Approval stays with someone else. */
export function AgentSheet({ api, state, target, onClose, onSubmitted }: Props) {
  const revising = target.kind === 'revise';
  const [initial] = useState<Draft>(() => (revising ? draftFromEntry(target.entry) : blankDraft));
  const [draft, setDraft] = useState<Draft>(initial);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const problems = validateDraft(draft, routeCap(state.profile?.modelRoutes, draft.model));
  const policyTools = state.profile?.policy.tools ?? [];

  // Escape and a click beside the sheet close it only when that loses nothing typed.
  const dismiss = () => (done || (!busy && draft === initial)) && onClose();

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) =>
    setDraft(current => ({ ...current, [field]: value }));
  const shown = (field: DraftField) => (attempted ? problems[field] : undefined);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (Object.keys(problems).length) return;
    setBusy(true);
    setError('');
    try {
      const body = draftPayload(draft, policyTools);
      if (target.kind === 'revise') await api.post(`/agents/${target.entry.id}/revisions`, body);
      else await api.post('/agents', body);
      await onSubmitted();
      setDone(true);
    } catch (failure) {
      setError(message(failure));
    } finally {
      set('proof', undefined);
      setBusy(false);
    }
  }

  return (
    <ModalBackdrop className="agent-sheet-backdrop" onDismiss={dismiss}>
      <form
        className="agent-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-sheet-title"
        onSubmit={submit}
        noValidate
      >
        {done ? (
          <Submitted revising={revising} onClose={onClose} />
        ) : (
          <>
            <header className="agent-sheet-head">
              <h2 id="agent-sheet-title">{revising ? `Revise ${target.entry.name}` : 'New agent'}</h2>
              <p>A different person approves every agent before it can run.</p>
            </header>
            <div className="agent-sheet-body">
              <Form>
                <Fields
                  draft={draft}
                  set={set}
                  shown={shown}
                  state={state}
                  policyTools={policyTools}
                  api={api}
                  purpose={target.kind === 'revise' ? purposes.agentRevise(target.entry.id) : purposes.agentPropose()}
                />
              </Form>
            </div>
            <footer className="agent-sheet-foot">
              <p className="error" role="alert" hidden={!error}>
                {error}
              </p>
              <button type="button" className="secondary" onClick={onClose}>
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                {revising ? 'Submit Revision' : 'Submit for Approval'}
              </button>
            </footer>
          </>
        )}
      </form>
    </ModalBackdrop>
  );
}

function Submitted({ revising, onClose }: { revising: boolean; onClose: () => void }) {
  return (
    <>
      <div className="agent-sheet-done" role="status">
        <span className="agent-sheet-done-icon">
          <Icon name="check" size={22} />
        </span>
        <h2 id="agent-sheet-title">Waiting for approval by a reviewer</h2>
        <p>
          {revising ? 'Your revision is recorded as a new version.' : 'Your draft is recorded.'} It appears under My
          drafts with its status, and it cannot run until someone else approves it. You can withdraw it while it waits.
        </p>
      </div>
      <footer className="agent-sheet-foot">
        <button type="button" className="primary" autoFocus onClick={onClose}>
          Done
        </button>
      </footer>
    </>
  );
}

interface FieldsProps {
  draft: Draft;
  set: <K extends keyof Draft>(field: K, value: Draft[K]) => void;
  shown: (field: DraftField) => string | undefined;
  state: WorkspaceState;
  policyTools: string[];
  api: PinApi;
  purpose: string;
}

function Fields({ draft, set, shown, state, policyTools, api, purpose }: FieldsProps) {
  const tools = allowedTools(draft.mode, policyTools);
  const routes = routeOptions(state.profile);
  const chosen = routes.find(route => route.route === draft.model);
  const cap = routeCap(state.profile?.modelRoutes, draft.model);
  const over = draft.instructions.trim().length > INSTRUCTIONS_MAX;
  return (
    <>
      <Field label="Name" help={shown('name')}>
        <input
          autoFocus
          value={draft.name}
          maxLength={100}
          onChange={e => set('name', e.target.value)}
          aria-invalid={!!shown('name')}
        />
      </Field>
      <Field label="Description" help={shown('description')}>
        <input
          value={draft.description}
          maxLength={500}
          onChange={e => set('description', e.target.value)}
          aria-invalid={!!shown('description')}
        />
      </Field>
      <Field
        label="Instructions"
        help={
          <span className={over || shown('instructions') ? 'agent-count over' : 'agent-count'}>
            {shown('instructions') ?? 'Retained as an immutable version.'}{' '}
            <span className="agent-counter">
              {draft.instructions.length} / {INSTRUCTIONS_MAX}
            </span>
          </span>
        }
      >
        <textarea
          rows={8}
          value={draft.instructions}
          onChange={e => set('instructions', e.target.value)}
          aria-invalid={!!shown('instructions')}
        />
      </Field>
      <Field label="Mode">
        <select
          value={draft.mode}
          onChange={e => {
            set('mode', e.target.value as AgentMode);
            set('tools', []);
          }}
        >
          <option value="chat">Chat</option>
          <option value="documents">Documents</option>
        </select>
      </Field>
      <Field
        label="Tools"
        help={
          tools.length
            ? 'The workspace policy is checked again on every call.'
            : 'No tools are available in this mode under the current policy.'
        }
      >
        {tools.map(tool => (
          <Check
            key={tool}
            checked={draft.tools.includes(tool)}
            onChange={on => set('tools', on ? [...draft.tools, tool] : draft.tools.filter(item => item !== tool))}
          >
            {toolLabels[tool] ?? tool}
          </Check>
        ))}
      </Field>
      <Field
        label="Model"
        help={
          chosen?.location === 'hosted'
            ? 'Prompts leave the company boundary and count against the paid allowance.'
            : 'Auto follows the workspace default for each run, preferring private routes.'
        }
      >
        <select value={draft.model} onChange={e => set('model', e.target.value)}>
          <option value="">Auto (recommended)</option>
          {routes.map(route => (
            <option key={route.route} value={route.route}>
              {describeRoute(route)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Memory">
        <select value={draft.memory} onChange={e => set('memory', e.target.value as Memory)}>
          <option value="none">No memory</option>
          <option value="conversation">Remember this conversation</option>
        </select>
      </Field>
      <Field
        label="Output limit (tokens)"
        help={
          shown('maxOutputTokens') ??
          (cap
            ? `Optional. At most ${cap} on this route; it can only lower the route's approved cap.`
            : 'Optional. It can only lower the approved cap of the route each run uses.')
        }
      >
        <input
          type="number"
          inputMode="numeric"
          min={OUTPUT_CAP_MIN}
          max={outputCapMax(cap)}
          step={1}
          value={draft.maxOutputTokens}
          placeholder={cap ? String(cap) : 'Route default'}
          onChange={e => set('maxOutputTokens', e.target.value)}
          aria-invalid={!!shown('maxOutputTokens')}
        />
      </Field>
      <Field label="Reason" help={shown('reason') ?? 'Shown to the reviewer and recorded in the Trail.'}>
        <input value={draft.reason} onChange={e => set('reason', e.target.value)} aria-invalid={!!shown('reason')} />
      </Field>
      <Reauth api={api} purpose={purpose} proof={draft.proof} onProof={proof => set('proof', proof)} />
      {shown('password') && <p className="error">{shown('password')}</p>}
    </>
  );
}

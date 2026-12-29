import { isActiveRun } from '@pin/core';
import { useEffect, useState } from 'react';
import { message, type PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Field, Section } from '../layout';
import { Status } from '../ui';
import { Markdown } from '../Markdown';
import { UnfinishedRun } from '../UnfinishedRun';
import { usePrefill } from '../quick/prefill';
import { defaultRoute } from '../models';
import { MaskedMarker, PrivacyNotice } from '../privacy/PrivacyNotice';
import { routeLocation, sendControl, useClientRules, useScreening } from '../privacy/useScreening';
import type { AgentEntry, AgentRun } from './types';
import type { AgentsUi } from './useAgentsUi';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  agent: AgentEntry;
  ui: AgentsUi;
}

export function AgentRunPanel({ api, state, agent, ui }: Props) {
  const [input, setInput] = useState('');
  usePrefill('agents', setInput);
  const [runId, setRunId] = useState('');
  const [recent, setRecent] = useState<AgentRun[]>([]);
  const detail = state.detail?.run.id === runId ? state.detail : undefined;
  const status = detail?.run.status;
  const working = isActiveRun({ status });
  const rules = useClientRules(api);
  const route = agent.model ?? defaultRoute(state.profile, agent.mode)?.route;
  const screening = useScreening(rules, input, {
    profile: agent.mode === 'chat' ? 'ordinary' : 'controlled',
    location: routeLocation(state.profile, route),
  });
  const control = sendControl(screening, 'Run agent');
  const refreshRecent = () =>
    api
      .get<AgentRun[]>(`/agents/${agent.id}/runs`)
      .then(setRecent)
      .catch(error => state.setError(message(error)));
  useEffect(() => {
    setRunId('');
    void refreshRecent();
  }, [agent.id]);
  useEffect(() => {
    if (status && !working) {
      void refreshRecent();
      void ui.refreshRuns();
    }
  }, [status]);
  // The sidebar's "Recent agent runs" opens a run here once its agent is selected.
  useEffect(() => {
    if (ui.focus?.agentId === agent.id) void open(ui.focus.runId);
  }, [ui.focus, agent.id]);
  async function run(event: React.FormEvent) {
    event.preventDefault();
    if (screening.decision === 'block') return;
    await state.action(async () => {
      const created = await api.post<AgentRun>(`/agents/${agent.id}/runs`, {
        input: input.trim(),
        conversationId: agent.memory === 'conversation' ? detail?.run.conversationId : undefined,
      });
      // Documents runs are recorded first; inference is an explicit second step.
      if (agent.mode === 'documents') await api.post(`/runs/${created.id}/infer`, { input: input.trim() });
      setRunId(created.id);
      await state.refreshDetail(created.id);
      void ui.refreshRuns();
      setInput('');
    });
  }
  async function open(id: string) {
    await state.action(() => state.refreshDetail(id));
    setRunId(id);
  }
  return (
    <Section eyebrow="Run on demand" title={agent.name}>
      <form className="agent-form" onSubmit={run}>
        <Field label="What should this agent work on?" wide>
          <textarea value={input} onChange={e => setInput(e.target.value)} rows={4} maxLength={200000} required />
        </Field>
        <div className="privacy-slot">
          <PrivacyNotice screening={screening} text={input} />
        </div>
        <button
          className="primary"
          disabled={state.busy || working || !input.trim() || control.disabled}
          title={control.disabled ? screening.blockReason : undefined}
        >
          {control.label}
        </button>
      </form>
      {detail && (
        <article className="agent-output" aria-live="polite">
          <div className="message-meta">
            <strong>Response</strong>
            <Status value={detail.run.status} />
            <MaskedMarker masked={detail.run.privacy?.masked} />
          </div>
          {detail.run.output ? (
            <div className="response">
              <Markdown>{detail.run.output}</Markdown>
            </div>
          ) : detail.run.partialOutput ? null : (
            <p className="response">
              {working ? 'Preparing a response…' : detail.run.error || 'No response retained.'}
            </p>
          )}
          {!detail.run.output && (
            <UnfinishedRun
              run={detail.run}
              check={detail.resume}
              busy={state.busy}
              onResume={() => void state.resume(detail.run.id)}
            />
          )}
        </article>
      )}
      <RecentRuns runs={recent} onOpen={id => void open(id)} />
    </Section>
  );
}

function RecentRuns({ runs, onOpen }: { runs: AgentRun[]; onOpen: (id: string) => void }) {
  if (!runs.length) return <p className="caption">No runs of this agent yet.</p>;
  return (
    <div className="agent-recent">
      <span className="eyebrow">Recent runs</span>
      {runs.map(run => (
        <button key={run.id} className="text-button" onClick={() => onOpen(run.id)}>
          {new Date(run.createdAt).toLocaleString()} · v{run.agent?.version} · <Status value={run.status} />
        </button>
      ))}
    </div>
  );
}

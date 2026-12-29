import { useEffect, useState } from 'react';
import { message, type PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { PageLead, Section } from '../layout';
import { AgentCatalog } from './AgentCatalog';
import { AgentDecisions } from './AgentDecisions';
import { AgentRunPanel } from './AgentRunPanel';
import { AgentSheet } from './AgentSheet';
import { MyDrafts } from './MyDrafts';
import { ScheduleDecisions } from './ScheduleDecisions';
import { ScheduleList } from './ScheduleList';
import { ScheduleSettingsPanel } from './ScheduleSettingsPanel';
import { ScheduleSheet } from './ScheduleSheet';
import { defaultScheduleSettings, type ScheduleEntry, type ScheduleSettings } from './schedule-draft';
import { mayPropose, myDrafts } from './draft';
import { PrefillNote } from '../quick/prefill';
import type { AgentsUi } from './useAgentsUi';
import type { AgentEntry } from './types';
import './agents.css';

export function Agents({ api, state, ui }: { api: PinApi; state: WorkspaceState; ui: AgentsUi }) {
  const [entries, setEntries] = useState<AgentEntry[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [schedules, setSchedules] = useState<ScheduleEntry[]>([]);
  const [settings, setSettings] = useState<ScheduleSettings>(defaultScheduleSettings);
  const [scheduling, setScheduling] = useState<AgentEntry>();
  const actor = state.profile?.actor;
  const canDecide = actor?.role === 'admin' || !!actor?.scopes.includes('gates:decide');
  const approved = entries.filter(entry => entry.status === 'approved' && entry.current);
  const selected = approved.find(entry => entry.id === selectedId);
  const drafts = myDrafts(entries, actor?.id);
  async function refresh() {
    setEntries(await api.get<AgentEntry[]>('/agents'));
    setSchedules(await api.get<ScheduleEntry[]>('/schedules'));
  }
  useEffect(() => {
    api.get<ScheduleSettings>('/schedule-settings').then(setSettings, () => undefined);
  }, [api]);
  useEffect(() => {
    void refresh().catch(error => state.setError(message(error)));
  }, [api]);
  // A run picked in the sidebar selects its agent; the run panel then opens the run itself.
  useEffect(() => {
    if (!ui.focus) return;
    if (approved.some(entry => entry.id === ui.focus!.agentId)) setSelectedId(ui.focus.agentId);
    else if (entries.length) state.setError('That agent is no longer approved, so its run cannot be opened here.');
  }, [ui.focus]);
  return (
    <section>
      <PageLead>Approved agents run when you ask. Anyone can propose one; a different person approves it.</PageLead>
      <Section eyebrow="Approved presets" title="Agent catalog">
        <PrefillNote section="agents" text="Choose an agent to run your prompt:" />
        <AgentCatalog
          agents={approved}
          routes={state.profile?.modelRoutes}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onSchedule={actor?.scopes.includes('runs:write') ? setScheduling : undefined}
        />
      </Section>
      {selected && <AgentRunPanel api={api} state={state} agent={selected} ui={ui} />}
      {mayPropose(actor) && (
        <MyDrafts
          api={api}
          state={state}
          drafts={drafts}
          refresh={refresh}
          onRevise={entry => ui.setSheet({ kind: 'revise', entry })}
        />
      )}
      <ScheduleList api={api} state={state} entries={schedules} refresh={refresh} />
      {canDecide && <ScheduleDecisions api={api} state={state} entries={schedules} refresh={refresh} />}
      {actor?.scopes.includes('policy:write') && (
        <ScheduleSettingsPanel
          key={JSON.stringify(settings)}
          api={api}
          state={state}
          settings={settings}
          onSaved={setSettings}
        />
      )}
      {canDecide && entries.length > 0 && (
        <AgentDecisions api={api} state={state} refresh={refresh} entries={entries} />
      )}
      {scheduling && (
        <ScheduleSheet
          api={api}
          state={state}
          agent={scheduling}
          settings={settings}
          onClose={() => setScheduling(undefined)}
          onSubmitted={refresh}
        />
      )}
      {ui.sheet && (
        <AgentSheet
          api={api}
          state={state}
          target={ui.sheet}
          onClose={() => ui.setSheet(undefined)}
          onSubmitted={refresh}
        />
      )}
    </section>
  );
}

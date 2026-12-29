import { Empty, Status } from '../ui';
import { modelLabel } from '../models';
import type { ModelRouteSummary } from '../api';
import './schedules.css';
import { memoryLabel, toolLabels, type AgentEntry } from './types';

interface Props {
  agents: AgentEntry[];
  routes?: ModelRouteSummary[];
  selectedId?: string;
  onSelect: (id: string) => void;
  /** Opens the Schedule sheet; absent when the caller cannot start runs. */
  onSchedule?: (agent: AgentEntry) => void;
}

export function AgentCatalog({ agents, routes, selectedId, onSelect, onSchedule }: Props) {
  if (!agents.length)
    return (
      <Empty icon="agents" title="No approved agents yet">
        Anyone can propose an agent with New agent; a different person approves it before it can run.
      </Empty>
    );
  return (
    <div className="agent-cards">
      {agents.map(agent => (
        <div className="agent-cell" key={agent.id}>
          <button
            className={`agent-card ${selectedId === agent.id ? 'selected' : ''}`}
            aria-pressed={selectedId === agent.id}
            onClick={() => onSelect(agent.id)}
          >
            <strong>{agent.name}</strong>
            <span className="agent-description">{agent.description}</span>
            <dl>
              <div>
                <dt>Model</dt>
                <dd>{agent.model ? modelLabel(agent.model, routes) : 'Auto'}</dd>
              </div>
              <div>
                <dt>Tools</dt>
                <dd>{agent.tools.length ? agent.tools.map(tool => toolLabels[tool] ?? tool).join(', ') : 'None'}</dd>
              </div>
              <div>
                <dt>Memory</dt>
                <dd>{memoryLabel(agent.memory)}</dd>
              </div>
            </dl>
            <small>
              {agent.mode === 'documents' ? 'Documents' : 'Chat'} · v{agent.version} <Status value={agent.status} />
            </small>
          </button>
          {onSchedule && (
            <button className="text-button" onClick={() => onSchedule(agent)}>
              Schedule…
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

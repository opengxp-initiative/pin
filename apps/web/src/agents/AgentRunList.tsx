import type { AgentRunSummary } from './types';
import { firstLine } from './draft';

/** Sidebar list for the Agents section; same rows as the other Recent lists. */
export function AgentRunList({
  runs,
  selectedRunId,
  onOpen,
}: {
  runs: AgentRunSummary[];
  selectedRunId?: string;
  onOpen: (run: AgentRunSummary) => void;
}) {
  return (
    <div className="recent">
      <span className="eyebrow">Recent agent runs</span>
      {runs.length ? (
        runs.slice(0, 12).map(run => (
          <button
            key={run.id}
            className={selectedRunId === run.id ? 'selected' : ''}
            aria-current={selectedRunId === run.id ? 'true' : undefined}
            onClick={() => onOpen(run)}
            title={`${run.agentName} · ${new Date(run.createdAt).toLocaleString()}`}
          >
            <span>{run.agentName}</span>
            <small>
              {firstLine(run.input)} ·{' '}
              {new Date(run.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
            </small>
          </button>
        ))
      ) : (
        <p className="caption">Runs of your agents will appear here.</p>
      )}
    </div>
  );
}

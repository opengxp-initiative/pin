import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';

/** Off by default. When on, API keys and delegations holding mcp:tools may use Pin's fixed MCP tool list. */
export function McpAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [pending, setPending] = useState<AdminChange>();

  async function refresh() {
    try {
      setEnabled((await api.get<{ enabled: boolean }>('/admin/mcp')).enabled);
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void refresh(), [api]);

  if (enabled === undefined) return <div className="skeleton" role="status" aria-label="Loading MCP settings" />;
  const next = !enabled;
  return (
    <>
      <div className="section admin-form" role="group" aria-label="MCP server">
        <div className="section-heading">
          <h3>MCP server</h3>
          <span className="caption">{enabled ? 'On' : 'Off'}</span>
        </div>
        <p className="caption">
          When you need this: to let an AI app that supports MCP, such as an assistant in another tool, work with Pin.
          Most workspaces leave it off.
        </p>
        <p className="caption">
          Lets integration apps use four fixed tools over the Model Context Protocol: search sources, list runs, read a
          run and start a run. Apps need an API key or delegation with the mcp:tools scope. Every call passes the same
          authorisation, budget and privacy checks as the app itself and is recorded in the Trail. No tool approves,
          writes files or changes governance.
        </p>
        <button
          className={enabled ? 'secondary' : 'primary'}
          disabled={state.busy}
          onClick={() =>
            setPending({
              method: 'POST',
              path: '/admin/mcp',
              label: next ? 'Turn the MCP server on' : 'Turn the MCP server off',
              body: { enabled: next },
              notice: next ? 'MCP server is on.' : 'MCP server is off.',
            })
          }
        >
          {next ? 'Turn on' : 'Turn off'}
        </button>
      </div>
      {pending && (
        <AdminConfirm
          key={pending.path}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={refresh}
        />
      )}
    </>
  );
}

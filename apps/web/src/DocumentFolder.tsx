import { native } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Icon } from './ui';

export interface LocalFile {
  relativePath: string;
  size: number;
  format: string;
}

export function DocumentFolder({ state, onRetain }: { state: WorkspaceState; onRetain: (file: LocalFile) => void }) {
  const { grant, setGrant, localFiles: files, setLocalFiles: setFiles } = state;
  if (!grant) return null;
  return (
    <section className="section">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Selected folder</span>
          <h3>{grant.label}</h3>
          <p className="caption">Grant expires {new Date(grant.expiresAt).toLocaleString()}</p>
        </div>
        <button
          className="text-button"
          onClick={() =>
            void state.action(async () => {
              await native('revoke_grant', { grantId: grant.grantId });
              setGrant(undefined);
              setFiles([]);
            }, 'Folder permission revoked.')
          }
        >
          Revoke access
        </button>
      </div>
      <div className="file-list">
        {files.map(file => (
          <div className="file-row" key={file.relativePath}>
            <Icon name="documents" />
            <span>
              <strong>{file.relativePath}</strong>
              <small>
                {file.format.toUpperCase()} · {(file.size / 1024).toFixed(1)} KB
              </small>
            </span>
            <button className="secondary small" disabled={state.busy} onClick={() => onRetain(file)}>
              Retain source
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

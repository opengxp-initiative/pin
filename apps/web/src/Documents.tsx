import { useRef, useState } from 'react';
import { native, nativeAvailable, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Icon, Json } from './ui';
import { ControlBar, Section } from './layout';
import { Markdown } from './Markdown';
import { useSourceViewer } from './SourceViewer';
import { DocumentFolder, type LocalFile } from './DocumentFolder';
import { ModelAssist } from './ModelAssist';
import { DraftForm } from './DraftForm';
import { PasteSource } from './PasteSource';
import { SourceSearch } from './SourceSearch';
import { Review } from './Review';
import { ControlledControls } from './ControlledControls';
import { UsecasePicker, useControlledUsecases } from './UsecasePicker';
import { useRestoredFolder } from './restoredFolder';
import { ModelPicker } from './ModelPicker';
interface Grant {
  grantId: string;
  label: string;
  expiresAt: string;
  deviceId: string;
}
export function Documents({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const { grant, setGrant, setLocalFiles: setFiles } = state;
  const [draft, setDraft] = useState({ destination: 'review-draft.md', content: '', format: 'md' });
  const uploadInput = useRef<HTMLInputElement>(null);
  const { destination, content, format } = draft;
  const citations = useSourceViewer(api, state);
  const usecases = useControlledUsecases(api, state);
  useRestoredFolder(api, state);
  const detail = state.detail?.run.mode === 'documents' ? state.detail : undefined;
  const hasSources = !!detail?.sources.length;
  const hasConfiguration = !!state.profile?.models.length && !!state.presetFor('documents');
  const canAdd = !state.busy && (!!detail || (!!usecases.usecaseId && hasConfiguration));
  // Rebuilt from the run record, so it is still here after a reload or re-login.
  const report = (
    detail?.events.filter(event => event.type === 'document.completeness').at(-1)?.data as
      { report?: unknown } | undefined
  )?.report;
  async function ensureRun(): Promise<string> {
    if (detail) return detail.run.id;
    const id = await state.createRun(
      'documents',
      'Review the completeness of the selected synthetic source documents.',
      usecases.usecaseId,
    );
    if (!id) throw new Error('A document run could not be created.');
    return id;
  }
  async function selectFolder() {
    await state.action(async () => {
      await api.connectNative();
      const selected = await native<Grant>('select_folder');
      if (grant && grant.grantId !== selected.grantId) state.reset();
      setGrant(selected);
      setFiles(await native<LocalFile[]>('list_files', { grantId: selected.grantId }));
    }, 'Folder permission granted for this paired device.');
  }
  async function readLocal(file: LocalFile) {
    if (!canAdd) return;
    await state.action(async () => {
      const id = await ensureRun();
      await native('upload_document', { runId: id, grantId: grant!.grantId, relativePath: file.relativePath });
      await state.refreshDetail(id);
    }, 'Source and extraction revision retained.');
  }
  async function upload(files: File[]) {
    if (!files.length || !canAdd) return;
    await state.action(async () => {
      for (const file of files) {
        if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name} exceeds the 10 MB document limit.`);
      }
      const id = await ensureRun();
      for (const file of files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 8192)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        const text = /\.(txt|md)$/i.test(file.name) ? await file.text() : '';
        await api.post(`/runs/${id}/sources`, {
          name: file.name,
          text,
          extraction: text ? 'utf8' : 'server extraction',
          rawBase64: btoa(binary),
        });
      }
      await state.refreshDetail(id);
    }, 'Uploaded sources retained. No hosted model was invoked by this upload.');
  }
  async function analyze() {
    await state.action(async () => {
      const snapshot = grant
        ? await native<{ destinationDigest: string | null; destinationContent?: string }>('destination_snapshot', {
            grantId: grant.grantId,
            relativePath: destination,
          })
        : { destinationDigest: null };
      await api.post(`/runs/${detail!.run.id}/analyze`, {
        destination,
        format,
        ...snapshot,
        deviceId: grant?.deviceId,
        grantId: grant?.grantId,
      });
      await state.refreshDetail(detail!.run.id);
    }, 'Completeness report and draft prepared from retained sources.');
  }
  async function propose() {
    await state.action(async () => {
      const snapshot = grant
        ? await native<{ destinationDigest: string | null; destinationContent?: string }>('destination_snapshot', {
            grantId: grant.grantId,
            relativePath: destination,
          })
        : { destinationDigest: null };
      await api.post(`/runs/${detail!.run.id}/proposals`, {
        kind: 'document',
        content,
        destination,
        format,
        ...snapshot,
        sourceIds: detail!.sources.map(source => source.id),
        deviceId: grant?.deviceId,
        grantId: grant?.grantId,
      });
      await state.refreshDetail(detail!.run.id);
      setDraft(current => ({ ...current, content: '' }));
    }, 'Draft staged as an exact proposal for review.');
  }
  return (
    <section>
      <div className="document-start">
        {!hasSources && (
          <div className="document-intro">
            <h2>Add your source documents</h2>
            <p>Add a file or paste text. Pin can then check what’s missing and prepare a draft for review.</p>
          </div>
        )}
        <div className="button-row">
          <button
            type="button"
            className={hasSources ? 'secondary' : 'primary'}
            disabled={!canAdd}
            onClick={() => uploadInput.current?.click()}
          >
            <Icon name="plus" size={16} /> {hasSources ? 'Add more documents' : 'Upload documents'}
          </button>
          <input
            ref={uploadInput}
            type="file"
            hidden
            multiple
            accept=".txt,.md,.pdf,.docx"
            disabled={!canAdd}
            onChange={event => {
              void upload(Array.from(event.target.files || []));
              event.target.value = '';
            }}
          />
          {nativeAvailable && (
            <button type="button" className="secondary" disabled={!canAdd} onClick={() => void selectFolder()}>
              <Icon name="folder" size={16} /> Choose local folder
            </button>
          )}
        </div>
        <p className="caption">
          TXT, Markdown, PDF or DOCX, up to 10 MB each. Pin uploads each source to your workspace server. Use synthetic
          demo material only.
        </p>
        {!detail && (!usecases.usecaseId || !hasConfiguration) && (
          <p role="status" className="caption warning">
            {usecases.status === 'loading' || (!state.profile && !state.error)
              ? 'Checking which use cases are available…'
              : usecases.status === 'failed'
                ? 'Pin could not load your workspace’s use cases.'
                : !usecases.usecaseId
                  ? 'Ask a workspace administrator to approve a use case before adding documents.'
                  : 'Ask a workspace administrator to enable an assistant and model for document work.'}
          </p>
        )}
        <PasteSource api={api} state={state} ensureRun={ensureRun} disabled={!canAdd} />
      </div>
      <details className="work-options">
        <summary>Document settings</summary>
        <ControlBar>
          <UsecasePicker state={state} usecases={usecases} mode="documents" />
          <ControlledControls state={state} mode="documents" />
          <ModelPicker state={state} section="documents" />
        </ControlBar>
      </details>
      <DocumentFolder state={state} onRetain={file => void readLocal(file)} />
      {hasSources && detail && (
        <Section
          title={
            <>
              Source documents <span className="count">{detail?.sources.length || 0}</span>
            </>
          }
          aside={
            <button className="primary" disabled={state.busy} onClick={() => void analyze()}>
              Check completeness
            </button>
          }
        >
          <div className="source-list">
            {detail.sources.map(source => (
              <details className="source" key={source.id}>
                <summary>
                  <Icon name="documents" size={16} />
                  <strong>{source.name}</strong>
                  <span>{source.extraction}</span>
                  <Icon name="arrow" size={14} />
                </summary>
                <p className="caption digest">
                  Source {source.id} · SHA-256 {source.digest}
                </p>
                <pre className="draft-preview">
                  {source.text ||
                    'No extracted text was returned. Inspect the extraction report before using this source.'}
                </pre>
              </details>
            ))}
          </div>
        </Section>
      )}
      {report != null && (
        <Section title="Completeness report" aside={<span className="caption">Deterministic source check</span>}>
          {typeof report === 'string' ? (
            <div className="response draft-response">
              <Markdown onCite={citations.open}>{report}</Markdown>
            </div>
          ) : (
            <Json value={report} />
          )}
        </Section>
      )}
      {detail?.proposals.map(proposal => (
        <Review key={proposal.id} proposal={proposal} api={api} state={state} />
      ))}
      {hasSources && <ModelAssist api={api} state={state} onCite={citations.open} />}
      {citations.viewer}
      {hasSources && <DraftForm state={state} values={draft} onChange={setDraft} onPropose={() => void propose()} />}
      {hasSources && <SourceSearch api={api} state={state} />}
    </section>
  );
}

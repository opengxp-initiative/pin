import { useState } from 'react';
import { message, type PinApi } from './api';
import { purposes, type FreshProof } from '@pin/core';
import { Reauth } from './Reauth';
import { ModalBackdrop } from './modal';
import './agents/agent-sheet.css';

interface Props {
  api: PinApi;
  conversationId: string;
  onClose: () => void;
  /** Runs after the server destroyed the key, so the view can reload the now unreadable runs. */
  onErased: () => Promise<void>;
}

/** HIG confirmation sheet for destroying one chat's content. It states the consequences before asking for proof. */
export function EraseChatSheet({ api, conversationId, onClose, onErased }: Props) {
  const [proof, setProof] = useState<FreshProof>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function erase(event: React.FormEvent) {
    event.preventDefault();
    if (!proof) return;
    setBusy(true);
    setError('');
    try {
      await api.delete(`/conversations/${conversationId}/content`, { proof });
      await onErased();
      onClose();
    } catch (failure) {
      setError(message(failure));
    } finally {
      // A spent ticket or typed password is never reused.
      setProof(undefined);
      setBusy(false);
    }
  }

  return (
    // Destructive: neither Escape nor a click beside it dismisses the sheet; Cancel (focused first) does.
    <ModalBackdrop className="agent-sheet-backdrop">
      <form className="agent-sheet" role="dialog" aria-modal="true" aria-labelledby="erase-chat-title" onSubmit={erase}>
        <header className="agent-sheet-head">
          <h2 id="erase-chat-title">Erase this chat’s content?</h2>
        </header>
        <div className="agent-sheet-body">
          <p>
            The messages and responses in this chat become unreadable. Only a content-free record remains in the Trail:
            that the chat existed, when, and that its content was erased.
          </p>
          <p>
            <strong>This can’t be undone.</strong>
          </p>
          <p className="caption">
            Not available for controlled runs, which are retained under policy, or while a legal hold applies. A run
            that is still working must be cancelled first.
          </p>
          <Reauth api={api} purpose={purposes.contentErase(conversationId)} proof={proof} onProof={setProof} />
        </div>
        <footer className="agent-sheet-foot">
          <p className="error" role="alert" hidden={!error}>
            {error}
          </p>
          <button type="button" className="secondary" autoFocus disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !proof}>
            {busy ? 'Erasing…' : 'Erase Content'}
          </button>
        </footer>
      </form>
    </ModalBackdrop>
  );
}

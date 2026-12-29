import { isActiveRun } from '@pin/core';
import { useEffect, useRef, useState } from 'react';
import { chatRoute, modelLabel, presetLabel } from './models';
import { PrivacyNotice, MaskedMarker, PrivacyStatus } from './privacy/PrivacyNotice';
import { privateRouteOption, routeLocation, sendControl, useChatScreening } from './privacy/useScreening';
import { maskSelection } from './privacy/chatInput';
import { Markdown } from './Markdown';
import { UnfinishedRun } from './UnfinishedRun';
import type { ViewProps } from './sectionTypes';
import { MessageFooter } from './MessageFooter';
import { Icon } from './ui';
import { ControlBar, Field } from './layout';
import { ERASED_NOTICE } from './erased';
import { useBudgetBlock } from './MyBudgetNotice';
import { EraseChatSheet } from './EraseChatSheet';
import { privateChatNotice } from './privateChat';
import { PrivateChatSwitch } from './PrivateChatSwitch';
import { ModelPicker } from './ModelPicker';
import type { WorkspaceState } from './useWorkspace';
const suggestions = [
  { label: 'Explain a term', prompt: 'What is the difference between a procedure and a work instruction?' },
  { label: 'Plan a document review', prompt: 'What should I check when reviewing a new procedure?' },
  { label: 'Draft a training checklist', prompt: 'Draft a training checklist for a fictional laboratory team.' },
];
export function Chat({ api, state, navigate }: ViewProps) {
  const [input, setInput] = useState('');
  const editor = useRef<HTMLTextAreaElement>(null);
  const [autoMask, setAutoMask] = useState(true);
  const [selected, setSelected] = useState(false);
  useEffect(() => {
    setInput('');
    setAutoMask(true);
    setSelected(false);
  }, [state.chatDraftRevision]);
  // The chat the erase sheet was opened for; the sheet never follows a later change of conversation.
  const [erasing, setErasing] = useState('');
  const isPrivate = state.privateChat.on;
  const route = chatRoute(state.profile, state.chosenModel('chat'), isPrivate);
  const { screening, outgoing, status, retry, version, detector, masking } = useChatScreening(
    api,
    input,
    routeLocation(state.profile, route?.route),
    autoMask,
  );
  const control = sendControl(screening);
  const privateRoute = privateRouteOption(state.profile);
  const blocked = useBudgetBlock(api, `${state.runs.length}:${state.detail?.run.status}`);
  const canSend = !!route && (isPrivate || !!state.presetFor('chat'));
  const unavailable = !!state.profile && !canSend;
  const chatRuns = state.runs.filter(run => run.mode === 'chat');
  const empty = chatRuns.length === 0;
  const running = state.detail?.run.mode === 'chat' && isActiveRun(state.detail.run);
  // Loads the run's record and opens it; nothing is left for the person to stage by hand.
  async function inspect(runId: string) {
    await state.action(() => state.refreshDetail(runId));
    navigate('trail');
  }
  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!outgoing) return;
    // Enter reaches this without the button: the same guards apply (no second run while one starts or streams).
    if (state.busy || running || blocked || !canSend) return;
    const id = await state.createRun('chat', outgoing, undefined, version);
    if (id) {
      setInput(current => (current === input ? '' : current));
      setAutoMask(true);
      setSelected(false);
    }
  }
  function redactSelection() {
    const field = editor.current;
    if (!field) return;
    setInput(maskSelection(input, field.selectionStart, field.selectionEnd, screening.findings));
    setSelected(false);
    field.focus();
  }
  return (
    <section className={`chat-page${empty ? ' is-empty' : ''}`}>
      {empty && (
        <div className="chat-intro">
          <h2>{isPrivate ? 'Start a private chat' : 'Ask Pin a question'}</h2>
          <p>Get an explanation, plan a task or draft something to review.</p>
        </div>
      )}
      {isPrivate && (
        <div className="chat-private notice" role="status">
          <Icon name="lock" size={16} />
          <span>{privateChatNotice(state.profile?.privateChat?.maxIdleMinutes, detector === 'remote')}</span>
          <button
            type="button"
            className="text-button"
            disabled={state.busy}
            onClick={() => state.privateChat.set(false)}
          >
            End private chat
          </button>
        </div>
      )}
      {erasing && erasing === state.conversationId && (
        <EraseChatSheet
          api={api}
          conversationId={erasing}
          onClose={() => setErasing('')}
          onErased={async () => {
            await state.selectConversation(erasing);
            await state.refreshConversations();
            state.setNotice('Chat content erased. A content-free record remains in the Trail.');
          }}
        />
      )}
      <div className="messages" aria-live="polite">
        {chatRuns.map(run => (
          <article className="exchange" key={run.id}>
            <div className="user-message">
              <span className="message-label">You</span>
              <p>{run.erased ? ERASED_NOTICE : run.input}</p>
              <MaskedMarker masked={run.privacy?.masked} />
            </div>
            <div className="assistant-message">
              <picture className="assistant-symbol">
                <source media="(prefers-color-scheme: dark)" srcSet="/identity/pin-mark-dark.svg" />
                <img src="/identity/pin-mark-light.svg" alt="" />
              </picture>
              <div>
                <div className="response">
                  {run.erased ? (
                    <p className="caption">{ERASED_NOTICE}</p>
                  ) : run.output ? (
                    <Markdown>{run.output}</Markdown>
                  ) : run.partialOutput || run.error ? null : (
                    <p>{isActiveRun(run) ? 'Preparing a response…' : 'No response was retained for this run.'}</p>
                  )}
                </div>
                {!run.erased && (
                  <UnfinishedRun
                    run={run}
                    check={state.detail?.run.id === run.id ? state.detail.resume : undefined}
                    busy={state.busy}
                    onResume={() => void state.resume(run.id)}
                  />
                )}
                {run.error && <p className="error">{run.error}</p>}
                <MessageFooter
                  run={run}
                  model={modelLabel(run.model, state.profile?.modelRoutes)}
                  onInspect={run.private ? undefined : () => void inspect(run.id)}
                />
              </div>
            </div>
          </article>
        ))}
      </div>
      <form className="composer" onSubmit={send}>
        <textarea
          ref={editor}
          aria-label="Message to assistant"
          placeholder={empty ? 'Type a question or describe a task…' : 'Ask a follow-up…'}
          value={input}
          spellCheck={false}
          autoCorrect="off"
          onChange={e => {
            setInput(e.target.value);
            if (!e.target.value.trim()) setAutoMask(true);
          }}
          onSelect={e => setSelected(e.currentTarget.selectionStart !== e.currentTarget.selectionEnd)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send(event);
            }
          }}
          rows={3}
        />
        {selected && input && (
          <button className="text-button mask-selection" type="button" onClick={redactSelection}>
            Mask selection
          </button>
        )}
        <div className="composer-footer">
          <div className="privacy-slot">
            {blocked ? (
              <span className="budget-limit" role="alert">
                {blocked}
              </span>
            ) : unavailable ? (
              <span className="budget-limit" role="status">
                Ask a workspace administrator to enable an assistant and model for chat.
              </span>
            ) : status ? (
              <PrivacyStatus status={status} retry={retry} />
            ) : screening.decision === 'allow' ? (
              <span className="caption">
                {masking === 'policy'
                  ? 'Workspace rules only'
                  : masking === 'required'
                    ? 'Auto-mask required'
                    : autoMask
                      ? 'Auto-mask on'
                      : 'Auto-mask off for this message'}{' '}
                · Synthetic demo material only
              </span>
            ) : (
              <PrivacyNotice
                local
                screening={screening}
                text={input.trim()}
                privateRoute={
                  !isPrivate && privateRoute
                    ? {
                        label: 'a private model',
                        choose: () => state.setChoice('chat', privateRoute.route),
                      }
                    : undefined
                }
              />
            )}
          </div>
          <div className="chat-send">
            {route?.location === 'hosted' && (
              <span className="chat-hosted" title={route.label}>
                Paid hosted model
              </span>
            )}
            {running ? (
              <button
                type="button"
                className="secondary"
                disabled={state.busy}
                onClick={() =>
                  void state.action(() => api.post(`/runs/${state.detail!.run.id}/cancel`), 'Cancellation recorded.')
                }
              >
                Cancel run
              </button>
            ) : (
              <button
                className="primary"
                disabled={state.busy || !outgoing || !canSend || control.disabled || !!blocked}
                title={control.disabled ? screening.blockReason : undefined}
              >
                {state.busy ? 'Starting…' : control.label}
                <Icon name="send" size={15} />
              </button>
            )}
          </div>
        </div>
      </form>
      {detector !== 'off' && !(isPrivate && detector === 'remote') && (
        <p className="composer-note">
          {detector === 'remote'
            ? 'After rule masking, Pin sends submitted text to a separate company server for a privacy check.'
            : detector === 'company'
              ? 'The company model checks submitted text on the Pin server and may mask more details.'
              : 'GLiNER checks this draft on your Mac.'}
        </p>
      )}
      {empty && (
        <div className="chat-examples" aria-label="Example prompts">
          <p>Try an example</p>
          <div className="suggestions">
            {suggestions.map(({ label, prompt }) => (
              <button
                key={label}
                type="button"
                onClick={() => {
                  setInput(prompt);
                  editor.current?.focus();
                }}
              >
                {label}
                <Icon name="arrow" size={14} />
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="chat-tools">
        <ChatSettings
          state={state}
          autoMask={masking === 'user' ? autoMask : masking === 'required'}
          managed={masking !== 'user'}
          setAutoMask={setAutoMask}
          canErase={!empty && !running && !isPrivate && !!state.conversationId}
          onErase={() => setErasing(state.conversationId)}
        />
        {empty && !isPrivate && (
          <button type="button" className="text-button" onClick={() => navigate('documents')}>
            Work with a document <Icon name="arrow" size={14} />
          </button>
        )}
      </div>
      <p className="composer-note">
        {isPrivate
          ? 'Check responses before using them.'
          : 'Pin keeps this chat in your workspace. Check responses before using them.'}
      </p>
    </section>
  );
}

function ChatSettings({
  state,
  canErase,
  onErase,
  autoMask,
  managed,
  setAutoMask,
}: {
  state: WorkspaceState;
  canErase: boolean;
  onErase: () => void;
  autoMask: boolean;
  managed: boolean;
  setAutoMask: (on: boolean) => void;
}) {
  return (
    <details className="work-options chat-options">
      <summary>Chat settings</summary>
      <ControlBar>
        <Field label="Assistant" hint={state.profile?.policy.localOnly ? 'Local-only policy' : undefined}>
          <select
            value={state.privateChat.on ? 'general' : state.presetFor('chat')}
            disabled={state.privateChat.on || !state.profile}
            onChange={e => state.setPreset('chat', e.target.value)}
          >
            {state.profile?.presets.map(preset => (
              <option key={preset} value={preset}>
                {presetLabel(preset)}
              </option>
            ))}
          </select>
        </Field>
        <ModelPicker state={state} section="chat" />
      </ControlBar>
      <div className="button-row">
        <label className="private-switch">
          Auto-mask this message
          <input
            type="checkbox"
            role="switch"
            checked={autoMask}
            disabled={state.busy || managed}
            onChange={e => setAutoMask(e.target.checked)}
          />
        </label>
        <PrivateChatSwitch state={state} />
        {canErase && (
          <button type="button" className="text-button" onClick={onErase}>
            Erase chat content…
          </button>
        )}
      </div>
      <p className="caption">
        {managed ? 'Your workspace controls automatic masking.' : 'Pin can replace detected details on this device.'}{' '}
        Select missed text to mask it. Credentials and required masks stay protected. Replies keep the placeholders.
      </p>
    </details>
  );
}

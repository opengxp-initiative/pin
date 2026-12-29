import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { native, type PinApi, type Profile } from '../api';
import { defaultRoute } from '../models';
import { PrivacyNotice, PrivacyStatus } from '../privacy/PrivacyNotice';
import { routeLocation, useChatScreening } from '../privacy/useScreening';
import { Markdown } from '../Markdown';
import { UnfinishedRun } from '../UnfinishedRun';
import { readQuickMode } from '../settings/storage';
import {
  maxPrompt,
  fieldHeight,
  handoff,
  nextMode,
  openConversation,
  quickKey,
  quickModeLabels,
  quickModes,
  submitKey,
  type Navigation,
  type QuickMode,
} from './handoff';
import { useQuickChat } from './useQuickChat';
import { useSharedSession } from './useSharedSession';
import './quick.css';

const hide = () => void native('hide_quick').catch(() => {});
const toMain = (target: Navigation) => void native('navigate_main', { target }).catch(() => {});

// The native window supplies the rounded corners and shadow; nothing here is a drag region.
export function QuickPanel() {
  const session = useSharedSession();
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    document.documentElement.classList.add('quick-window');
    const node = panel.current;
    if (!node) return;
    const fit = () => void native('resize_quick', { height: Math.ceil(node.offsetHeight) }).catch(() => {});
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    fit();
    return () => observer.disconnect();
  }, []);
  return (
    <div className="quick-panel" ref={panel}>
      {session.status === 'ready' && <Prompt key={session.api.sessionKey} api={session.api} />}
      {session.status === 'signedOut' && <SignedOut />}
    </div>
  );
}

function SignedOut() {
  return (
    <div className="quick-signed-out">
      <strong>Sign in to Pin</strong>
      <p>The quick prompt uses your Pin session.</p>
      <button className="primary" autoFocus onClick={() => toMain({ section: 'chat' })}>
        Open Pin
      </button>
    </div>
  );
}

function Prompt({ api }: { api: PinApi }) {
  const chat = useQuickChat(api);
  const [mode, setMode] = useState<QuickMode>(readQuickMode);
  const [text, setText] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  // Quick chats use the server's default route, so its location decides how strictly to screen.
  const [profile, setProfile] = useState<Profile>();
  useEffect(() => {
    api.get<Profile>('/me').then(setProfile, () => undefined);
  }, [api]);
  const tooLong = mode === 'chat' && text.trim().length > maxPrompt;
  const { screening, outgoing, status, retry, version, detector } = useChatScreening(
    api,
    mode === 'chat' && !tooLong ? text : '',
    routeLocation(profile, defaultRoute(profile, 'chat')?.route),
  );

  // Each time the panel is summoned: a fresh prompt in the default mode, unless an answer is still arriving.
  useEffect(() => {
    const summoned = () => {
      field.current?.focus();
      if (chat.running) return;
      setMode(readQuickMode());
      setText('');
      chat.reset();
    };
    window.addEventListener('focus', summoned);
    return () => window.removeEventListener('focus', summoned);
  }, [chat.running, chat.reset]);
  useEffect(() => grow(field.current), [text]);
  useEffect(() => field.current?.focus(), []);

  const submit = useCallback(() => {
    if (mode !== 'chat') return toMain(handoff(mode, text));
    if (outgoing && !chat.starting && !chat.running) {
      setText(outgoing);
      void chat.send(outgoing, version);
    }
  }, [mode, text, chat.starting, chat.running, chat.send, outgoing, version]);
  const open = useCallback(() => {
    if (chat.run && mode === 'chat') toMain(openConversation(chat.run.conversationId));
    else submit();
  }, [chat.run, mode, submit]);

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const key = quickKey(event);
    if (key) event.preventDefault();
    if (key?.action === 'close') hide();
    else if (key?.action === 'mode') setMode(key.mode);
    else if (key?.action === 'cycle') setMode(current => nextMode(current, key.backwards));
    else if (key?.action === 'open') open();
    else if (submitKey(event.nativeEvent)) {
      event.preventDefault();
      submit();
    }
  }
  return (
    <>
      <textarea
        ref={field}
        className="quick-field"
        aria-label="Prompt"
        spellCheck={false}
        autoCorrect="off"
        placeholder="Ask Pin…"
        rows={1}
        value={text}
        onChange={event => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="quick-bar">
        <div className="quick-modes" role="radiogroup" aria-label="Mode">
          {quickModes.map((id, index) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={mode === id}
              title={`${quickModeLabels[id]} (⌘${index + 1})`}
              onClick={() => {
                setMode(id);
                field.current?.focus();
              }}
            >
              {quickModeLabels[id]}
            </button>
          ))}
        </div>
        {tooLong ? (
          <span role="alert" className="caption">
            Use Chat for messages over 12,000 characters.
          </span>
        ) : mode === 'chat' && status ? (
          <PrivacyStatus status={status} retry={retry} />
        ) : screening.decision === 'allow' ? (
          <span className="quick-hint">
            {mode === 'chat' ? '↩ Send' : `↩ Open ${quickModeLabels[mode]}`} · ⇧↩ New line
          </span>
        ) : (
          <PrivacyNotice screening={screening} text={text.trim()} local compact />
        )}
      </div>
      {mode === 'chat' && detector === 'remote' && (
        <span className="caption">A separate company server checks submitted text after rule masking.</span>
      )}
      {mode === 'chat' && detector === 'company' && (
        <span className="caption">Company model checks submitted text on the Pin server.</span>
      )}
      {mode === 'chat' && (chat.run || chat.error) && (
        <div className="quick-answer-area">
          {chat.run && (
            <div className="quick-answer" aria-live="polite">
              {chat.run.output ? (
                <Markdown>{chat.run.output}</Markdown>
              ) : chat.run.partialOutput ? (
                <UnfinishedRun run={chat.run} />
              ) : (
                <p className="quick-status">
                  {chat.running ? 'Preparing a response…' : chat.run.error || 'No response was retained.'}
                </p>
              )}
            </div>
          )}
          {chat.error && (
            <p className="error" role="alert">
              {chat.error}
            </p>
          )}
          {chat.run && (
            <div className="quick-actions">
              <button className="secondary" onClick={open}>
                Open in Pin <kbd>⌘↩</kbd>
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// Grow to about four lines, then scroll.
function grow(node: HTMLTextAreaElement | null) {
  if (!node) return;
  node.style.height = 'auto';
  const line = parseFloat(getComputedStyle(node).lineHeight) || 24;
  node.style.height = `${fieldHeight(node.scrollHeight, line)}px`;
}

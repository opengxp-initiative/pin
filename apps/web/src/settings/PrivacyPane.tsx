import { useEffect, useState } from 'react';
import { message, type PinApi } from '../api';
import { Field, Form } from './Form';

interface MyRetention {
  chat: { defaultDays: number; maxDays: number; chosenDays: number | null; effectiveDays: number; options: number[] };
  controlled: { userControl: boolean; rule: string };
}

// Chat retention is the only retention a person controls, and only downwards. The server enforces every bound.
export function PrivacyPane({ api }: { api: PinApi }) {
  const [mine, setMine] = useState<MyRetention>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get<MyRetention>('/me/retention').then(setMine, reason => setError(message(reason)));
  }, [api]);

  async function choose(value: string) {
    if (!mine) return;
    const days = Number(value);
    setSaving(true);
    setError('');
    try {
      setMine(await api.put<MyRetention>('/me/retention', { chatDays: days === mine.chat.defaultDays ? null : days }));
    } catch (reason) {
      setError(message(reason));
    } finally {
      setSaving(false);
    }
  }

  if (!mine)
    return error ? <p className="error">{error}</p> : <p className="caption">Loading your privacy settings…</p>;
  const { chat } = mine;
  return (
    <Form>
      <Field
        label="Delete my chats after"
        help={`Counted from the last message in a chat. Your organisation keeps chats at most ${chat.defaultDays} days, so you can shorten this but not extend it.`}
      >
        <select
          aria-label="Delete my chats after"
          value={chat.effectiveDays}
          disabled={saving}
          onChange={event => void choose(event.target.value)}
        >
          <option disabled value="">
            Keep until I delete (not allowed by your organisation)
          </option>
          {[...new Set([...chat.options, chat.effectiveDays])]
            .sort((a, b) => a - b)
            .map(days => (
              <option key={days} value={days}>
                {days} days{days === chat.defaultDays ? ' (organisation default)' : ''}
              </option>
            ))}
        </select>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </Field>
      <Field label="What is kept">
        <p className="settings-help">
          Ordinary chats and their uploaded text are deleted when this period ends. Pin keeps a note that the deletion
          happened (what kind of item, its id and the policy), never its content.
        </p>
        <p className="settings-help">
          Controlled records, such as reviewed drafts, approvals and evidence, follow the quality retention schedule of
          their use case. You cannot shorten or delete them, and deleting a chat leaves them in place.
        </p>
        <p className="settings-help">A legal hold set by your legal team pauses all deletion for what it covers.</p>
        <p className="settings-help">
          Limit: the audit Trail records that you chatted and when. Until content encryption is switched on, it also
          holds the text of your messages, which this setting does not remove.
        </p>
      </Field>
    </Form>
  );
}

import { Markdown } from './Markdown';
import type { Event, ResumeCheck, Run } from './api';

/** Streamed text of the run's latest attempt, as the Trail holds it. */
export function liveText(events: Event[]) {
  const start = events.map(event => event.type).lastIndexOf('run.resumed') + 1;
  return events
    .slice(start)
    .filter(event => event.type === 'text_delta')
    .map(event => (event.data as { delta?: string }).delta || '')
    .join('');
}

/**
 * What a run that ended without its full answer showed, marked incomplete, and the owner's resume control when the
 * server allows it. `check` comes from the run detail; without it no control is offered.
 */
export function UnfinishedRun({
  run,
  check,
  busy,
  onResume,
}: {
  run: Run;
  check?: ResumeCheck;
  busy?: boolean;
  onResume?: () => void;
}) {
  const offer = run.status === 'interrupted' && check && onResume;
  if (!run.partialOutput && !offer) return null;
  return (
    <div className="unfinished-run">
      {run.partialOutput && (
        <>
          <p className="caption">Incomplete. The run stopped here; this is the text that was shown, as recorded.</p>
          <div className="response partial-response">
            <Markdown>{run.partialOutput}</Markdown>
          </div>
        </>
      )}
      {offer &&
        (check.resumable ? (
          <p className="caption">
            <button className="secondary" disabled={busy} onClick={onResume}>
              Resume run
            </button>{' '}
            Runs again from the recorded input and configuration. {check.reason}.
          </p>
        ) : (
          <p className="caption">Cannot be resumed: {check.reason}.</p>
        ))}
    </div>
  );
}

import type { Bundle } from './bundle';

/** The last administration changes about this person, newest first. */
export function PersonHistory({ events }: { events: Bundle['events'] }) {
  return (
    <fieldset>
      <legend>Recent changes</legend>
      {events.length === 0 && <p className="caption">No administration changes are recorded for this person yet.</p>}
      <ul className="member-list">
        {events.map(event => (
          <li key={event.seq}>
            <span className="member-name">
              <strong>{event.summary}</strong>
              <small>
                {new Date(event.at).toLocaleString()} · {event.actorName}
                {event.reason && ` · “${event.reason}”`}
              </small>
            </span>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

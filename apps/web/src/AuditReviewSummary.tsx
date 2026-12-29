export interface ReviewRow {
  seq: number;
  type: string;
  actorId: string;
  at: string;
}
export interface ReviewFlag {
  id: string;
  severity: 'attention' | 'info';
  title: string;
  detail: string;
  seqs: number[];
}
export interface TrailSummary {
  totals: { events: number; firstSeq: number | null; lastSeq: number | null };
  byType: { type: string; count: number }[];
  sections: Record<string, { total: number; rows: ReviewRow[] }>;
  flags: ReviewFlag[];
  chain: { verified: boolean; checked: number; headSeq: number | null; brokenAt: number | null };
  limits: string[];
  privateChats?: { runs: number; ended: number };
}

const titles: Record<string, string> = {
  privilegedChanges: 'Privileged and role changes',
  policyRegistryChanges: 'Policy, registry and configuration changes',
  failedAuthentications: 'Failed authentications (refused SSO)',
  freshAuthFailures: 'Failed fresh-authentication confirmations',
  deletionsExpiries: 'Deletions and expiries',
  uncertainOutcomes: 'Uncertain outcomes',
  outOfHoursAdmin: 'Administrative activity outside business hours',
};

// Metadata only: the server sends types, actors and times, never content or free text.
export function SummaryView({ summary }: { summary: TrailSummary }) {
  return (
    <div className="audit-summary">
      <p className="caption">
        {summary.totals.events} events
        {summary.totals.firstSeq !== null && ` (seq ${summary.totals.firstSeq} to ${summary.totals.lastSeq})`}. Hash
        chain:{' '}
        {summary.chain.verified
          ? `verified over ${summary.chain.checked} events`
          : `BROKEN at seq ${summary.chain.brokenAt}`}
        .
      </p>
      {summary.privateChats && (
        <p className="caption">
          Private chats: {summary.privateChats.runs} run(s), {summary.privateChats.ended} ended and erased. Counts only;
          private content is not kept.
        </p>
      )}
      {summary.flags.length === 0 && <p className="callout">No anomaly flags for this period.</p>}
      {summary.flags.map(flag => (
        <p key={flag.id} className={flag.severity === 'attention' ? 'callout error' : 'callout'} role="note">
          <strong>{flag.title}</strong> ({flag.severity}): {flag.detail}
          {flag.seqs.length > 0 && ` Seq ${flag.seqs.join(', ')}.`}
        </p>
      ))}
      <details>
        <summary>Events by type ({summary.byType.length})</summary>
        <table>
          <tbody>
            {summary.byType.map(item => (
              <tr key={item.type}>
                <td>{item.type}</td>
                <td>{item.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      {Object.entries(titles).map(([key, title]) => {
        const section = summary.sections[key];
        return (
          <details key={key}>
            <summary>
              {title}: {section?.total ?? 0}
            </summary>
            {section?.rows.map(row => (
              <p className="caption" key={row.seq}>
                #{row.seq} · {row.type} · {row.actorId} · {new Date(row.at).toISOString()}
              </p>
            ))}
          </details>
        );
      })}
      <ul className="caption">
        {summary.limits.map(limit => (
          <li key={limit}>{limit}</li>
        ))}
      </ul>
    </div>
  );
}

export interface Finding {
  severity: 'observation' | 'deviation';
  grade?: 'critical' | 'major' | 'minor';
  text: string;
}

export function FindingsEditor({
  findings,
  onChange,
  gradeRequired,
}: {
  gradeRequired?: boolean;
  findings: Finding[];
  onChange: (next: Finding[]) => void;
}) {
  const set = (index: number, patch: Partial<Finding>) =>
    onChange(findings.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  return (
    <fieldset>
      <legend>Findings</legend>
      {findings.map((finding, index) => (
        <div className="form-grid" key={index}>
          <select
            aria-label="Finding type"
            value={finding.severity}
            onChange={e => set(index, { severity: e.target.value as Finding['severity'], grade: undefined })}
          >
            <option value="observation">Observation</option>
            <option value="deviation">Deviation</option>
          </select>
          {finding.severity === 'deviation' && (
            <select
              aria-label="Deviation severity"
              required={gradeRequired && !!finding.text.trim()}
              value={finding.grade ?? ''}
              onChange={event => set(index, { grade: (event.target.value || undefined) as Finding['grade'] })}
            >
              <option value="">Select severity</option>
              <option value="minor">Minor</option>
              <option value="major">Major</option>
              <option value="critical">Critical</option>
            </select>
          )}
          <input
            aria-label="Finding"
            value={finding.text}
            minLength={3}
            onChange={e => set(index, { text: e.target.value })}
          />
          <button
            type="button"
            className="text-button"
            onClick={() => onChange(findings.filter((_, i) => i !== index))}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="secondary"
        onClick={() => onChange([...findings, { severity: 'observation', text: '' }])}
      >
        Add finding
      </button>
    </fieldset>
  );
}

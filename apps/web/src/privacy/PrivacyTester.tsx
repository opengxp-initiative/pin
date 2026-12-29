import { useMemo, useState } from 'react';
import { describeFindings, screen, type Context, type Rules } from '@pin/privacy';

const sample = 'Frau Dr. Anna Weber (geb. 12.05.1980), anna.weber@example.org, IBAN DE89 3704 0044 0532 0130 00.';

// Runs the unsaved rules against sample text, with the same engine the composer and server use.
export function PrivacyTester({ rules }: { rules: Rules }) {
  const [text, setText] = useState(sample);
  const [profile, setProfile] = useState<Context['profile']>('ordinary');
  const [location, setLocation] = useState<Context['location']>('hosted');
  const result = useMemo(() => screen(text, rules, { profile, location }), [text, rules, profile, location]);
  return (
    <div className="privacy-list">
      <span className="eyebrow">Test rules · model excluded</span>
      <textarea aria-label="Test text" rows={3} value={text} onChange={e => setText(e.target.value)} />
      <div className="privacy-add">
        <select
          aria-label="Test profile"
          value={profile}
          onChange={e => setProfile(e.target.value as Context['profile'])}
        >
          <option value="ordinary">ordinary profile</option>
          <option value="controlled">controlled profile</option>
        </select>
        <select
          aria-label="Test route"
          value={location}
          onChange={e => setLocation(e.target.value as Context['location'])}
        >
          <option value="hosted">hosted model</option>
          <option value="private">private model</option>
        </select>
      </div>
      <p role="status">
        <strong>{result.decision}</strong>{' '}
        {result.findings.length ? `· ${describeFindings(result.findings)}` : '· nothing found'}
      </p>
      <ul>
        {result.findings.map((f, i) => (
          <li key={`${f.start}-${i}`}>
            <span className="privacy-chip" data-decision={f.action}>
              {f.action}
            </span>
            {f.label} <code>{text.slice(f.start, f.end)}</code>{' '}
            <span className="caption">{f.confidence} confidence</span>
          </li>
        ))}
      </ul>
      {result.decision === 'mask' && <p className="privacy-preview">{result.masked}</p>}
    </div>
  );
}

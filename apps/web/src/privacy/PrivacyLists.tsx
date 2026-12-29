import { useState } from 'react';
import { patternProblem, type PatternRule, type Rules, type TermRule } from '@pin/privacy';

type Props = { rules: Rules; set: (patch: Partial<Rules>) => void };
const termActions = ['warn', 'mask', 'block'] as const;

export function PrivacyGlossary({ rules, set }: Props) {
  const [term, setTerm] = useState('');
  const [category, setCategory] = useState('project');
  const [action, setAction] = useState<TermRule['action']>('block');
  const add = () => {
    if (term.trim().length < 2) return;
    set({ terms: [...rules.terms, { term: term.trim(), category: category.trim() || 'term', action }] });
    setTerm('');
  };
  return (
    <div className="privacy-list">
      <span className="eyebrow">Confidential terms ({rules.terms.length})</span>
      <p className="caption">
        Project codenames, product names, customer names, compound IDs. Matched as whole words, ignoring case and
        accents. Members receive only salted hashes. Remove a term by saving a version without it.
      </p>
      {!rules.terms.length && (
        <p className="caption">No confidential terms yet. Add a project or customer name below.</p>
      )}
      <ul>
        {rules.terms.map((item, index) => (
          <li key={`${item.term}-${index}`}>
            <strong>{item.term}</strong>
            <span className="caption">{item.category}</span>
            <select
              aria-label={`Action for ${item.term}`}
              value={item.action}
              onChange={e =>
                set({
                  terms: rules.terms.map((t, i) =>
                    i === index ? { ...t, action: e.target.value as TermRule['action'] } : t,
                  ),
                })
              }
            >
              {termActions.map(a => (
                <option key={a}>{a}</option>
              ))}
            </select>
            <button
              type="button"
              className="text-button"
              onClick={() => set({ terms: rules.terms.filter((_, i) => i !== index) })}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <div className="privacy-add">
        <input
          aria-label="New term"
          placeholder="Term, e.g. Project Aurora"
          value={term}
          onChange={e => setTerm(e.target.value)}
        />
        <input
          aria-label="Category"
          placeholder="Category"
          value={category}
          onChange={e => setCategory(e.target.value)}
        />
        <select aria-label="Action" value={action} onChange={e => setAction(e.target.value as TermRule['action'])}>
          {termActions.map(a => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <button type="button" className="secondary" onClick={add}>
          Add term
        </button>
      </div>
    </div>
  );
}

export function PrivacyPatterns({ rules, set }: Props) {
  const [draft, setDraft] = useState<PatternRule>({ id: '', label: '', kind: 'subject-id', pattern: '' });
  const [sample, setSample] = useState('');
  const problem = draft.pattern ? patternProblem(draft.pattern) : null;
  const matches = (() => {
    if (!draft.pattern || problem || !sample) return [];
    try {
      return [...sample.matchAll(new RegExp(draft.pattern, 'giud'))].map(m => m[1] ?? m[0]);
    } catch {
      return [];
    }
  })();
  const valid = /^[a-z][a-z0-9-]{1,39}$/.test(draft.id) && draft.label.trim() && draft.pattern && !problem;
  return (
    <div className="privacy-list">
      <span className="eyebrow">Custom ID patterns ({rules.patterns.length})</span>
      <p className="caption">
        Subject or patient ID schemes and batch numbers as regular expressions. A capture group marks the sensitive
        part. Nested quantifiers are rejected.
      </p>
      {!rules.patterns.length && (
        <p className="caption">No custom patterns yet. Add one if your subject or batch IDs follow a fixed format.</p>
      )}
      <ul>
        {rules.patterns.map(p => (
          <li key={p.id}>
            <strong>{p.label}</strong>
            <code>{p.pattern}</code>
            <button
              type="button"
              className="text-button"
              onClick={() => set({ patterns: rules.patterns.filter(x => x.id !== p.id) })}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <div className="privacy-add">
        <input
          aria-label="Pattern id"
          placeholder="id, e.g. study-x"
          value={draft.id}
          onChange={e => setDraft({ ...draft, id: e.target.value })}
        />
        <input
          aria-label="Pattern label"
          placeholder="Label"
          value={draft.label}
          onChange={e => setDraft({ ...draft, label: e.target.value })}
        />
        <select
          aria-label="Pattern kind"
          value={draft.kind}
          onChange={e => setDraft({ ...draft, kind: e.target.value as PatternRule['kind'] })}
        >
          <option value="subject-id">subject ID</option>
          <option value="batch">batch number</option>
        </select>
        <input
          aria-label="Regular expression"
          placeholder="\bXS-\d{4}-\d{3}\b"
          value={draft.pattern}
          onChange={e => setDraft({ ...draft, pattern: e.target.value })}
        />
        <input
          aria-label="Regex test text"
          placeholder="Test text, e.g. Teilnehmer XS-2031-007"
          value={sample}
          onChange={e => setSample(e.target.value)}
        />
        <button
          type="button"
          className="secondary"
          disabled={!valid}
          onClick={() => {
            set({ patterns: [...rules.patterns, { ...draft, label: draft.label.trim() }] });
            setDraft({ id: '', label: '', kind: 'subject-id', pattern: '' });
          }}
        >
          Add pattern
        </button>
      </div>
      <p className="caption" role="status">
        {problem ??
          (sample && draft.pattern
            ? matches.length
              ? `Matches: ${matches.join(', ')}`
              : 'No match in the test text.'
            : '')}
      </p>
    </div>
  );
}

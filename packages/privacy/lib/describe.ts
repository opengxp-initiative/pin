import type { Finding, Kind } from './types.ts';

const names: Record<Kind, [string, string]> = {
  secret: ['a credential', 'credentials'],
  email: ['an email address', 'email addresses'],
  phone: ['a phone number', 'phone numbers'],
  iban: ['an IBAN', 'IBANs'],
  card: ['a card number', 'card numbers'],
  'tax-id': ['a tax ID', 'tax IDs'],
  'social-security': ['a social security number', 'social security numbers'],
  'birth-date': ['a date of birth', 'dates of birth'],
  address: ['a postal address', 'postal addresses'],
  person: ['a person name', 'person names'],
  organization: ['an organization', 'organizations'],
  'subject-id': ['a subject ID', 'subject IDs'],
  batch: ['a batch number', 'batch numbers'],
  term: ['a confidential term', 'confidential terms'],
};

/** Counts per kind. Safe for the Trail: never contains matched text. */
export function countKinds(findings: Finding[]) {
  const counts: Partial<Record<Kind, number>> = {};
  for (const f of findings) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
  return counts;
}

/** "Contains an email address and 2 confidential terms". */
export function describeFindings(findings: Finding[]) {
  const broken = findings.filter(f => f.unevaluated);
  const parts = Object.entries(countKinds(findings.filter(f => !f.unevaluated))).map(([kind, n]) =>
    n === 1 ? names[kind as Kind][0] : `${n} ${names[kind as Kind][1]}`,
  );
  for (const f of broken)
    parts.push(`text the custom pattern "${f.label}" could not check (a privacy administrator must fix the pattern)`);
  if (parts.length === 0) return '';
  const last = parts.pop()!;
  return 'Contains ' + (parts.length ? `${parts.join(', ')} and ${last}` : last);
}

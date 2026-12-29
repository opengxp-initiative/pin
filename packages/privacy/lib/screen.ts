import {
  actionOrder,
  type Action,
  type Context,
  type Finding,
  type Kind,
  type ModelSpan,
  modelKinds,
  type Recognizer,
  type Rules,
  type ScreenResult,
} from './types.ts';
import { fold } from './fold.ts';
import { defaultPolicy } from './rules.ts';
import { emailRecognizer, phoneRecognizer } from './recognizers/contact.ts';
import { cardRecognizer, ibanRecognizer } from './recognizers/financial.ts';
import { socialSecurityRecognizer, taxIdRecognizer } from './recognizers/german.ts';
import { addressRecognizer, birthDateRecognizer, personRecognizer } from './recognizers/personal.ts';
import { pharmaRecognizer } from './recognizers/pharma.ts';
import { glossaryRecognizer } from './recognizers/glossary.ts';
import { credentialRecognizer } from './recognizers/credentials.ts';

export const builtinRecognizers: Recognizer[] = [
  glossaryRecognizer,
  ibanRecognizer,
  cardRecognizer,
  taxIdRecognizer,
  socialSecurityRecognizer,
  pharmaRecognizer,
  emailRecognizer,
  birthDateRecognizer,
  phoneRecognizer,
  addressRecognizer,
  personRecognizer,
];

// When spans overlap, the more specific kind wins (a validated IBAN beats a card or phone guess).
const priority: Kind[] = [
  'secret',
  'term',
  'iban',
  'card',
  'tax-id',
  'social-security',
  'subject-id',
  'batch',
  'email',
  'birth-date',
  'phone',
  'address',
  'person',
  'organization',
];

const placeholderName: Record<Kind, string> = {
  secret: 'SECRET',
  email: 'EMAIL',
  phone: 'PHONE',
  iban: 'IBAN',
  card: 'CARD',
  'tax-id': 'TAXID',
  'social-security': 'SSN',
  'birth-date': 'DOB',
  address: 'ADDRESS',
  person: 'PERSON',
  organization: 'ORG',
  'subject-id': 'SUBJECT',
  batch: 'BATCH',
  term: 'TERM',
};

/**
 * Screens text with pattern and dictionary recognizers. With `context`, actions are resolved against the
 * workspace policy for that profile and route location; without it they are the rules' own actions.
 * This reduces risk; it is not anonymisation and misses what no pattern describes.
 */
export function screen(
  text: string,
  rules: Rules,
  context?: Context,
  recognizers: Recognizer[] = builtinRecognizers,
): ScreenResult {
  const raw = recognizers.flatMap(r => r.recognize(text, rules));
  const findings = resolveOverlaps(raw.map(f => (context ? { ...f, action: effectiveAction(f, rules, context) } : f)));
  const placeholders = placeholdersFor(text, findings);
  return {
    findings,
    decision: strongest(findings.map(f => f.action)),
    masked: applyMask(text, findings, placeholders),
    placeholders,
  };
}

/** Chat adds irreversible credential masks. The composer can apply stricter local protection. */
export function screenChat(
  text: string,
  rules: Rules,
  location: Context['location'],
  spans: ModelSpan[] = [],
): ScreenResult {
  const model: Recognizer = { id: 'pii-model', recognize: () => modelFindings(text, rules, spans) };
  const result = screen(text, rules, { profile: 'ordinary', location }, [
    ...builtinRecognizers,
    credentialRecognizer,
    model,
  ]);
  // Managed masking also applies to legacy clients and direct submissions.
  if (result.decision === 'warn' && rules.chat?.masking === 'required') return { ...result, decision: 'mask' };
  return result;
}

const splitsPair = (text: string, at: number) =>
  at > 0 && at < text.length && text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;

function modelFindings(text: string, rules: Rules, spans: ModelSpan[]): Finding[] {
  const chat = rules.chat;
  if (!chat || chat.detector === 'off') return [];
  if (!Array.isArray(spans) || spans.length > 10000) throw new Error('Invalid detector response');
  const found: Finding[] = [];
  for (const { start, end, kind, score } of spans) {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= end ||
      end > text.length ||
      splitsPair(text, start) ||
      splitsPair(text, end) ||
      !modelKinds.includes(kind) ||
      !Number.isFinite(score) ||
      score < 0 ||
      score > 1
    )
      throw new Error('Invalid detector span');
    const action = rules.kindActions[kind] ?? 'warn';
    if (score < chat.threshold || !chat.categories.includes(kind) || action === 'allow') continue;
    found.push({ start, end, kind, action, label: kind + ' (model)', confidence: score >= 0.85 ? 'high' : 'medium' });
  }
  return found;
}

/** Intrinsic action of a finding combined with the policy cell for this profile and route location. */
export function effectiveAction(finding: Finding, rules: Rules, context: Context): Action {
  const policy = rules.policy ?? defaultPolicy();
  const base = policy.matrix[context.profile][context.location];
  const own =
    context.location === 'hosted' || policy.strictPrivate || finding.kind === 'secret'
      ? finding.action
      : strongest([finding.action, 'warn'], true);
  return strongest([base, own === 'allow' ? 'warn' : own]);
}

/** Replaces findings inside [from, to) with their placeholders. */
export function applyMask(text: string, findings: Finding[], placeholders: string[], from = 0, to = text.length) {
  let out = '';
  let cursor = from;
  findings.forEach((f, i) => {
    if (f.start < from || f.end > to) return;
    out += text.slice(cursor, f.start) + placeholders[i];
    cursor = f.end;
  });
  return out + text.slice(cursor, to);
}

export function strongest(actions: Action[], weakest = false): Action {
  let best: Action = weakest ? 'block' : 'allow';
  for (const action of actions) {
    const diff = actionOrder.indexOf(action) - actionOrder.indexOf(best);
    if (weakest ? diff < 0 : diff > 0) best = action;
  }
  return best;
}

// Cover the union: a glossary word inside an email must never expose the rest of the address.
function resolveOverlaps(found: Finding[]) {
  const accepted: Finding[] = [];
  for (const f of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = accepted.at(-1);
    if (!last || last.end <= f.start) {
      accepted.push(f);
      continue;
    }
    const action = strongest([last.action, f.action]);
    const winner = preferredFinding(last, f);
    accepted[accepted.length - 1] = { ...winner, start: last.start, end: Math.max(last.end, f.end), action };
  }
  return accepted;
}

function preferredFinding(a: Finding, b: Finding) {
  if (a.unevaluated || b.unevaluated) return a.unevaluated ? a : b;
  if (a.action !== b.action) return strongest([a.action, b.action]) === a.action ? a : b;
  return priority.indexOf(a.kind) <= priority.indexOf(b.kind) ? a : b;
}

// The same value always gets the same placeholder within one text, so the model can still follow references.
function placeholdersFor(text: string, findings: Finding[]) {
  const seen = new Map<string, string>();
  const counters = new Map<Kind, number>();
  const reserved = new Set(text.match(/\[[A-Z]+_\d+\]/g));
  return findings.map(f => {
    if (f.kind === 'secret') return '[SECRET]';
    const value = text.slice(f.start, f.end);
    const key = f.kind + ':' + (f.kind === 'term' ? fold(value) : value.normalize('NFC').toLowerCase());
    if (!seen.has(key)) {
      let n = (counters.get(f.kind) ?? 0) + 1;
      while (reserved.has('[' + placeholderName[f.kind] + '_' + n + ']')) n++;
      counters.set(f.kind, n);
      seen.set(key, `[${placeholderName[f.kind]}_${n}]`);
    }
    return seen.get(key)!;
  });
}

/** Escalating actions; `allow` means "do not report". */
export type Action = 'allow' | 'warn' | 'mask' | 'block';
export const actionOrder: Action[] = ['allow', 'warn', 'mask', 'block'];

export type Kind =
  | 'secret'
  | 'email'
  | 'phone'
  | 'iban'
  | 'card'
  | 'tax-id'
  | 'social-security'
  | 'birth-date'
  | 'address'
  | 'person'
  | 'organization'
  | 'subject-id'
  | 'batch'
  | 'term';

export type Confidence = 'high' | 'medium' | 'low';
export type Profile = 'ordinary' | 'controlled';
/** Route location as the Registry reports it, collapsed: `private` covers company-private and test routes. */
export type Location = 'hosted' | 'private';

export interface Finding {
  kind: Kind;
  start: number;
  end: number;
  confidence: Confidence;
  action: Action;
  label: string;
  /** Glossary category or custom pattern id, when the kind has one. */
  category?: string;
  /** A custom pattern that could not run; its finding covers the whole text with action `block`. */
  unevaluated?: boolean;
}

export interface TermRule {
  term: string;
  category: string;
  action: Exclude<Action, 'allow'>;
}

export interface PatternRule {
  id: string;
  label: string;
  kind: 'subject-id' | 'batch';
  /**
   * Regex source, matched case-insensitively by RE2: JavaScript syntax without lookaround or backreferences.
   * A capture group, when present, marks the sensitive part.
   */
  pattern: string;
  action?: Exclude<Action, 'allow'>;
}

export interface PolicyMatrix {
  matrix: Record<Profile, Record<Location, Action>>;
  /** When false, glossary actions on private routes are capped at `warn`. */
  strictPrivate: boolean;
}

/** Glossary terms as salted hashes of normalised token sequences (see hash.ts). */
export interface HashedTerms {
  salt: string;
  entries: { hash: string; prefilter: number; tokens: number; category: string; action: Exclude<Action, 'allow'> }[];
}

export const modelKinds = ['person', 'organization', 'address', 'email', 'phone'] as const;
export type ModelKind = (typeof modelKinds)[number];
export interface ModelSpan {
  start: number;
  end: number;
  kind: ModelKind;
  score: number;
}

export interface ChatPolicy {
  detector: 'off' | 'mac' | 'company' | 'remote';
  /** Operator-defined service ID. Only present in the stored/admin remote policy. */
  serviceId?: string;
  masking: 'user' | 'required' | 'policy';
  threshold: number;
  categories: ModelKind[];
}

export const defaultChatPolicy = (): ChatPolicy => ({
  detector: 'off',
  masking: 'user',
  threshold: 0.6,
  categories: ['person', 'email', 'phone', 'address'],
});

export interface Rules {
  chat?: ChatPolicy;
  version: number;
  policy: PolicyMatrix;
  /** Per built-in kind action; `allow` switches a kind off. */
  kindActions: Partial<Record<Kind, Action>>;
  terms: TermRule[];
  hashedTerms?: HashedTerms;
  patterns: PatternRule[];
}

export interface Context {
  profile: Profile;
  location: Location;
}

export interface ScreenResult {
  findings: Finding[];
  decision: Action;
  /** Text with every finding replaced by a typed placeholder, consistent within this text. */
  masked: string;
  /** Placeholder per finding, same order as `findings`. */
  placeholders: string[];
}

/** Extension point for a later NER sidecar (e.g. Presidio). Must stay synchronous and local in the shared engine. */
export interface Recognizer {
  id: string;
  recognize(text: string, rules: Rules): Finding[];
}

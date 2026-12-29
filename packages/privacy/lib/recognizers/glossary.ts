import type { Finding, HashedTerms, Recognizer, TermRule } from '../types.ts';
import { tokenize, type Token } from '../fold.ts';
import { prefilter, termHash, termTokens } from '../hash.ts';

interface Node {
  children: Map<string, Node>;
  term?: TermRule;
}

const tries = new WeakMap<TermRule[], Node>();

// Token trie: whole-term matching is exact because tokens are whole words.
function trieFor(terms: TermRule[]) {
  let root: Node | undefined = tries.get(terms);
  if (root) return root;
  root = { children: new Map() };
  for (const rule of terms) {
    let node: Node = root;
    for (const token of termTokens(rule.term)) {
      if (!node.children.has(token)) node.children.set(token, { children: new Map() });
      node = node.children.get(token)!;
    }
    if (node !== root) node.term = rule;
  }
  tries.set(terms, root);
  return root;
}

function plainMatches(tokens: Token[], terms: TermRule[]): Finding[] {
  const root = trieFor(terms);
  const found: Finding[] = [];
  for (let i = 0; i < tokens.length; i++) {
    let node: Node | undefined = root.children.get(tokens[i].text);
    for (let j = i; node; j++) {
      if (node.term) found.push(termFinding(node.term.category, node.term.action, tokens[i].start, tokens[j].end));
      node = tokens[j + 1] && node.children.get(tokens[j + 1].text);
    }
  }
  return found;
}

function hashedMatches(tokens: Token[], hashed: HashedTerms): Finding[] {
  const byFilter = new Map<number, HashedTerms['entries']>();
  for (const entry of hashed.entries) byFilter.set(entry.prefilter, [...(byFilter.get(entry.prefilter) ?? []), entry]);
  const found: Finding[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const candidates = byFilter.get(prefilter(tokens[i].text));
    if (!candidates) continue;
    for (const length of new Set(candidates.map(c => c.tokens))) {
      if (i + length > tokens.length) continue;
      const hash = termHash(
        hashed.salt,
        tokens.slice(i, i + length).map(t => t.text),
      );
      const hit = candidates.find(c => c.tokens === length && c.hash === hash);
      if (hit) found.push(termFinding(hit.category, hit.action, tokens[i].start, tokens[i + length - 1].end));
    }
  }
  return found;
}

const termFinding = (category: string, action: Finding['action'], start: number, end: number): Finding => ({
  kind: 'term',
  start,
  end,
  confidence: 'high',
  action,
  label: 'confidential term',
  category,
});

export const glossaryRecognizer: Recognizer = {
  id: 'glossary',
  recognize(text, rules) {
    if (rules.terms.length === 0 && !rules.hashedTerms?.entries.length) return [];
    const tokens = tokenize(text);
    return [
      ...(rules.terms.length ? plainMatches(tokens, rules.terms) : []),
      ...(rules.hashedTerms ? hashedMatches(tokens, rules.hashedTerms) : []),
    ];
  },
};

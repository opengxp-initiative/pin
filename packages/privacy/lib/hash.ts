import { tokenize } from './fold.ts';
import { sha256Hex } from './sha256.ts';
import type { HashedTerms, TermRule } from './types.ts';

export const termTokens = (term: string) => tokenize(term).map(t => t.text);

/** 64-bit salted digest of a normalised token sequence. */
export const termHash = (salt: string, tokens: string[]) => sha256Hex(`${salt}\u0000${tokens.join(' ')}`).slice(0, 16);

/** Cheap 32-bit filter on the first token so the client rarely needs SHA-256. */
export function prefilter(token: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) h = Math.imul(h ^ token.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Client form of the glossary: no plaintext terms, only salted hashes of whole-term token sequences. */
export function hashTerms(terms: TermRule[], salt: string): HashedTerms {
  const entries: HashedTerms['entries'] = [];
  for (const rule of terms) {
    const tokens = termTokens(rule.term);
    if (tokens.length === 0) continue;
    entries.push({
      hash: termHash(salt, tokens),
      prefilter: prefilter(tokens[0]),
      tokens: tokens.length,
      category: rule.category,
      action: rule.action,
    });
  }
  return { salt, entries };
}

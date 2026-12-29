export interface Token {
  /** Folded form: lowercase, no diacritics or invisible format characters, ß as ss. */
  text: string;
  start: number;
  end: number;
}

// Invisible format characters (zero-width space and joiner, soft hyphen, BOM) stay inside a token and fold away, so
// "Zephy<ZWSP>rin" is still the word Zephyrin instead of two harmless fragments.
const tokenPattern = /[\p{L}\p{N}\p{M}\p{Cf}]+/gu;

export function fold(text: string) {
  return (
    text
      .normalize('NFD')
      .replace(/[\p{M}\p{Cf}]+/gu, '')
      .toLowerCase()
      .replace(/ß/g, 'ss')
      // German transliteration: Mueller, Müller and Muller are one name for matching purposes.
      .replace(/([aou])e/g, '$1')
  );
}

/** Whole-word units for glossary matching: boundaries are non-letter, non-digit characters. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(tokenPattern)) {
    const folded = fold(m[0]);
    if (folded) tokens.push({ text: folded, start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

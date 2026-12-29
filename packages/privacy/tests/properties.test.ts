import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { screen, defaultRules, clientRules, type Rules } from '../index.ts';

// A configured block term must be found however the text spells it, within the documented normalisation: case,
// diacritics (precomposed or combining), German transliteration, any non-letter separator and invisible format characters.
const word = fc.stringMatching(/^[a-z]{3,8}$/);
const term = fc.array(word, { minLength: 1, maxLength: 3 }).map(words => words.join(' '));
const noise = fc.array(fc.constantFrom('x', 'seven', 'der', 'a', '1'), { maxLength: 4 }).map(w => w.join(' '));
const separator = fc.stringMatching(/^[ \t\n.,;:!?()/\-_|]{1,4}$/);
const accent = fc.constantFrom('', '', '̈', '́', '̂', '̧');
const invisible = fc.constantFrom('', '', '', '​', '­', '‍', '⁠', '﻿');

/** Spells `words` with random case, combining marks and invisible characters inside and separators between them. */
const spelled = (words: string[]) =>
  fc
    .tuple(
      fc.array(fc.array(fc.tuple(fc.boolean(), accent, invisible), { minLength: 8, maxLength: 8 }), {
        minLength: words.length,
        maxLength: words.length,
      }),
      fc.array(separator, { minLength: words.length, maxLength: words.length }),
      fc.boolean(),
    )
    .map(([styles, separators, composed]) => {
      const text = words
        .map((w, i) =>
          [...w]
            .map((ch, j) => {
              const [upper, mark, hidden] = styles[i]![j]!;
              return (upper ? ch.toUpperCase() : ch) + mark + hidden;
            })
            .join(''),
        )
        .map((w, i) => w + (i < words.length - 1 ? separators[i]! : ''))
        .join('');
      return composed ? text.normalize('NFC') : text.normalize('NFD');
    });

const rulesFor = (blocked: string): Rules => ({
  ...defaultRules(),
  terms: [{ term: blocked, category: 'secret', action: 'block' }],
});

// @req INV-14
test('property: a block term never gets through under random casing, separators, accents and invisible characters', () => {
  fc.assert(
    fc.property(
      term.chain(t => fc.tuple(fc.constant(t), spelled(t.split(' ')), noise, noise, separator)),
      ([blocked, variant, before, after, gap]) => {
        const rules = rulesFor(blocked);
        const text = `${before}${gap}${variant}${gap}${after}`;
        for (const used of [rules, clientRules(rules, 'property-salt')]) {
          const result = screen(text, used);
          assert.equal(result.decision, 'block', JSON.stringify(text));
          assert.ok(result.findings.some(f => f.kind === 'term' && f.action === 'block'));
          assert.ok(!result.masked.includes(variant.normalize('NFC').replace(/[​­‍⁠﻿]/g, '')));
        }
      },
    ),
    { numRuns: 300 },
  );
});

// @req INV-14
test('property: text without the term is not blocked, and a term inside a longer word is not a match', () => {
  fc.assert(
    // Disjoint alphabets: the ä/ae folding would otherwise merge letters across the join ("ua" + "e").
    fc.property(fc.stringMatching(/^[b-d]{3,8}$/), fc.stringMatching(/^[x-z]{1,4}$/), (blocked, extra) => {
      const rules = rulesFor(blocked);
      assert.equal(screen(`${blocked}${extra} ${extra}${blocked}`, rules).decision, 'allow');
    }),
    { numRuns: 200 },
  );
});

// @req INV-14
test('known limit: look-alike letters from other alphabets are not folded', () => {
  // Cyrillic "а" is a different letter, so this spelling is a different word. Documented in privacy-screening.md.
  assert.equal(screen('Projekt Auror\u0430', rulesFor('Projekt Aurora')).decision, 'allow');
});

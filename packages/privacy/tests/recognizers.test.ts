import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { screen, defaultRules, sha256Hex, patternProblem, type Kind, type Rules } from '../index.ts';

const rules = (extra: Partial<Rules> = {}): Rules => ({ ...defaultRules(), ...extra });
const kinds = (text: string, r = rules()) => screen(text, r).findings.map(f => f.kind);
const spans = (text: string, kind: Kind, r = rules()) =>
  screen(text, r)
    .findings.filter(f => f.kind === kind)
    .map(f => text.slice(f.start, f.end));

// @req FR-11
test('emails, including umlaut domains', () => {
  assert.deepEqual(spans('Mail an anna.mueller+x@firma-gmbh.de bitte', 'email'), ['anna.mueller+x@firma-gmbh.de']);
  assert.deepEqual(spans('a@b.de und jörg@bücher.de', 'email'), ['a@b.de', 'jörg@bücher.de']);
  assert.deepEqual(spans('kein @ hier, user@localhost', 'email'), []);
});

// @req FR-11
test('phone numbers: German national, international, separators; short numbers are ignored', () => {
  assert.deepEqual(spans('Ruf mich an: 0176 12345678.', 'phone'), ['0176 12345678']);
  assert.deepEqual(spans('+49 (0) 30 1234567 oder +1 415 555 2671', 'phone'), [
    '+49 (0) 30 1234567',
    '+1 415 555 2671',
  ]);
  assert.deepEqual(spans('Tel. 030/1234567', 'phone'), ['030/1234567']);
  assert.deepEqual(spans('Version 12.3 vom 01.02.2024, Seite 12', 'phone'), []);
});

// @req FR-11
test('IBAN needs a valid mod-97 checksum and does not swallow the following word', () => {
  assert.deepEqual(spans('GB29 NWBK 6016 1331 9268 19', 'iban'), ['GB29 NWBK 6016 1331 9268 19']);
  assert.deepEqual(spans('IBAN DE89 3704 0044 0532 0130 00 bitte', 'iban'), ['DE89 3704 0044 0532 0130 00']);
  assert.deepEqual(spans('DE89370400440532013000 und fertig', 'iban'), ['DE89370400440532013000']);
  assert.deepEqual(spans('DE89 3704 0044 0532 0130 01', 'iban'), []);
});

// @req FR-11
test('card numbers need Luhn; an IBAN is not reported as a card', () => {
  assert.deepEqual(spans('4111111111111111', 'card'), ['4111111111111111']);
  assert.deepEqual(spans('4111111111111112', 'card'), []);
  assert.deepEqual(spans('Karte 4111 1111 1111 1111 danke', 'card'), ['4111 1111 1111 1111']);
  assert.deepEqual(spans('Karte 4111 1111 1111 1112', 'card'), []);
  assert.ok(!kinds('DE89370400440532013000').includes('card'));
});

// @req FR-11
test('German tax ID: checksum, repetition structure and leading zero', () => {
  for (const valid of ['65929970489', '86095742719']) assert.deepEqual(spans(valid, 'tax-id'), [valid]);
  for (const invalid of ['65929970480', '05929970489', '11111111111']) assert.deepEqual(spans(invalid, 'tax-id'), []);
  assert.deepEqual(spans('Steuer-ID 65 929 970 489 liegt vor', 'tax-id'), ['65 929 970 489']);
  assert.deepEqual(spans('Nummer 65929970480', 'tax-id'), []);
});

// @req FR-11
test('social security number by shape', () => {
  assert.deepEqual(spans('SV-Nr. 12 150586 M 123', 'social-security'), ['12 150586 M 123']);
  assert.deepEqual(spans('65150586M123', 'social-security'), ['65150586M123']);
});

// @req FR-11
test('dates of birth only in context; the date alone is the span', () => {
  assert.deepEqual(spans('Patient geb. 12.05.1980 wurde', 'birth-date'), ['12.05.1980']);
  assert.deepEqual(spans('DOB: 1980-05-12', 'birth-date'), ['1980-05-12']);
  assert.deepEqual(spans('born on 3 March 1975', 'birth-date'), ['3 March 1975']);
  assert.deepEqual(spans('Geburtsdatum: 7. Juli 1969', 'birth-date'), ['7. Juli 1969']);
  assert.deepEqual(spans('Der Vertrag vom 12.05.1980 gilt', 'birth-date'), []);
});

// @req FR-11
test('addresses and names are heuristic and low confidence', () => {
  const text = 'Frau Dr. Anna Weber, Hauptstraße 12, 10115 Berlin';
  const found = screen(text, rules()).findings;
  assert.ok(found.every(f => f.confidence === 'low'));
  assert.deepEqual(spans(text, 'person'), ['Frau Dr. Anna Weber']);
  assert.deepEqual(spans(text, 'address'), ['Hauptstraße 12', '10115 Berlin']);
  assert.deepEqual(spans('Herr Müller kommt', 'person'), ['Herr Müller']);
  assert.deepEqual(spans('Berliner Str. 5 und 221 Baker Street', 'address'), ['Berliner Str. 5', '221 Baker Street']);
});

// @req FR-11
test('pharma: context subject and batch ids, plus admin patterns', () => {
  assert.deepEqual(spans('Patient ID: ABC-0042 reagierte', 'subject-id'), ['ABC-0042']);
  assert.deepEqual(spans('subject number is fine', 'subject-id'), []);
  assert.deepEqual(spans('Charge Nr. L2209-17 freigegeben', 'batch'), ['L2209-17']);
  assert.deepEqual(spans('Lot 8841A', 'batch'), ['8841A']);
  const custom = rules({
    patterns: [{ id: 'study-x', label: 'Study X subject', kind: 'subject-id', pattern: '\\bXS-\\d{4}-\\d{3}\\b' }],
  });
  assert.deepEqual(spans('Teilnehmer XS-2031-007 und XS-2031-008', 'subject-id', custom), [
    'XS-2031-007',
    'XS-2031-008',
  ]);
  assert.equal(screen('XS-2031-007', custom).findings[0].category, 'study-x');
});

// @req FR-11
test('admin patterns: nested quantifiers and empty matches are rejected', () => {
  assert.match(patternProblem('(a+)+$')!, /Nested/);
  assert.match(patternProblem('(')!, /valid/);
  assert.match(patternProblem('a*')!, /empty/);
  assert.equal(patternProblem('\\bXS-\\d+\\b'), null);
});

// @req FR-11
test('glossary: case- and diacritic-insensitive whole terms, multi-word, longest match', () => {
  const r = rules({
    terms: [
      { term: 'Projekt Aurora', category: 'project', action: 'block' },
      { term: 'Aurora', category: 'project', action: 'warn' },
      { term: 'Müller', category: 'customer', action: 'mask' },
      { term: 'Straße-X', category: 'product', action: 'warn' },
    ],
  });
  assert.deepEqual(spans('geheim: PROJEKT   aurora läuft', 'term', r), ['PROJEKT   aurora']);
  assert.deepEqual(spans('Aurora ist ein Name; Auroras nicht', 'term', r), ['Aurora']);
  assert.deepEqual(spans('MUELLER vs Muller vs Müller', 'term', r), ['MUELLER', 'Muller', 'Müller']);
  assert.deepEqual(spans('Strasse x', 'term', r), ['Strasse x']);
  assert.equal(screen('Projekt Aurora', r).decision, 'block');
});

// @req FR-11
test('sha256 matches node crypto', () => {
  for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'Müller ß 日本']) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s).digest('hex'));
  }
});

// The built-in patterns run on RegExp against every prompt, so they need the linear behaviour RE2 gives admin patterns.
// Before the fix `lot` followed by 4 000 spaces took 30 s (cubic) and `born` followed by 200 000 spaces over 45 s.
// @req INV-10 INV-14
test('built-in patterns and overlap resolution stay fast on a hostile prompt of the maximum length', () => {
  const max = 200_000;
  const hostile: [string, string][] = [
    ['batch cue, spaces', 'lot' + ' '.repeat(max)],
    ['batch cue, newlines', 'batch no' + '\n'.repeat(max)],
    ['subject cue, spaces', 'patient id' + ' '.repeat(max)],
    ['birth cue, spaces', 'born on' + ' '.repeat(max)],
    ['repeated cue, no digit', 'lot-'.repeat(max / 4)],
    ['many short findings', 'a@b.co '.repeat(Math.floor(max / 7))],
  ];
  for (const [name, text] of hostile) {
    const started = performance.now();
    const result = screen(text, rules());
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `${name} took ${elapsed.toFixed(0)} ms`);
    assert.equal(result.findings.length, name === 'many short findings' ? Math.floor(max / 7) : 0, name);
  }
  // The rewritten gaps accept what the old ones did: cue, optional number word, optional separator, any spacing.
  assert.deepEqual(spans('Lot  no.  :  AB-1234 and batch#77A1 and Charge: X9Y8Z', 'batch'), [
    'AB-1234',
    '77A1',
    'X9Y8Z',
  ]);
  assert.deepEqual(spans('Patient ID # XS-001, subject no.:AB12', 'subject-id'), ['XS-001', 'AB12']);
  assert.deepEqual(spans('geb. am: 01.02.1990, born - 1990-02-01', 'birth-date'), ['01.02.1990', '1990-02-01']);
});

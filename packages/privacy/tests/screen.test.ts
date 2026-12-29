import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { screen, defaultRules, clientRules, describeFindings, countKinds, type Rules } from '../index.ts';

const glossary: Rules['terms'] = [
  { term: 'Projekt Aurora', category: 'project', action: 'block' },
  { term: 'Zephyrin', category: 'compound', action: 'mask' },
  { term: 'Kunde Müller AG', category: 'customer', action: 'warn' },
];
const full: Rules = { ...defaultRules(), terms: glossary };
const salt = randomBytes(8).toString('hex');

// @req FR-11
test('masking is typed and consistent within one text', () => {
  const text = 'Mail a@x.de, dann b@y.de, nochmal A@X.DE. Zephyrin und zephyrin.';
  const result = screen(text, full);
  assert.equal(result.masked, 'Mail [EMAIL_1], dann [EMAIL_2], nochmal [EMAIL_1]. [TERM_1] und [TERM_1].');
  assert.deepEqual(result.placeholders.slice(0, 3), ['[EMAIL_1]', '[EMAIL_2]', '[EMAIL_1]']);
});

// @req FR-11
test('decision is the strongest action; without findings it is allow', () => {
  assert.equal(screen('Nichts Besonderes hier.', full).decision, 'allow');
  assert.equal(screen('Mail a@x.de', full).decision, 'warn');
  assert.equal(screen('Zephyrin', full).decision, 'mask');
  assert.equal(screen('Zephyrin und Projekt Aurora', full).decision, 'block');
  const off: Rules = { ...full, kindActions: { email: 'allow' } };
  assert.equal(screen('Mail a@x.de', off).decision, 'allow');
});

// @req FR-11 INV-14
test('policy matrix: profile x route location, strictPrivate and defaults', () => {
  const ctx = (profile: 'ordinary' | 'controlled', location: 'hosted' | 'private') => ({ profile, location });
  const email = 'Mail a@x.de';
  assert.equal(screen(email, full, ctx('ordinary', 'hosted')).decision, 'warn');
  assert.equal(screen(email, full, ctx('controlled', 'hosted')).decision, 'mask');
  assert.equal(screen(email, full, ctx('controlled', 'private')).decision, 'warn');
  // A block term is capped at warn on private routes unless the workspace is strict.
  assert.equal(screen('Projekt Aurora', full, ctx('ordinary', 'private')).decision, 'warn');
  assert.equal(screen('Projekt Aurora', full, ctx('ordinary', 'hosted')).decision, 'block');
  const strict: Rules = { ...full, policy: { ...full.policy, strictPrivate: true } };
  assert.equal(screen('Projekt Aurora', strict, ctx('ordinary', 'private')).decision, 'block');
  const matrix: Rules = {
    ...full,
    policy: { ...full.policy, matrix: { ...full.policy.matrix, ordinary: { hosted: 'block', private: 'mask' } } },
  };
  assert.equal(screen(email, matrix, ctx('ordinary', 'hosted')).decision, 'block');
  assert.equal(screen(email, matrix, ctx('ordinary', 'private')).decision, 'mask');
  assert.equal(screen('nichts', matrix, ctx('ordinary', 'hosted')).decision, 'allow');
});

// @req FR-11
test('client bundle holds no plaintext term and still matches the same terms', () => {
  const bundle = clientRules(full, salt);
  const json = JSON.stringify(bundle).toLowerCase();
  for (const t of ['aurora', 'zephyrin', 'müller', 'mueller']) assert.ok(!json.includes(t), t);
  assert.deepEqual(bundle.terms, []);
  const text = 'Wir sprechen über PROJEKT aurora und ZEPHYRIN sowie Kunde Mueller AG.';
  const server = screen(text, full).findings.map(f => [f.start, f.end, f.action]);
  const client = screen(text, bundle).findings.map(f => [f.start, f.end, f.action]);
  assert.equal(server.length, 3);
  assert.deepEqual(client, server);
  assert.equal(screen('Projekt Auroras', bundle).findings.length, 0);
  // Different salt, different hashes: a bundle is not portable across workspaces.
  assert.notEqual(clientRules(full, 'other').hashedTerms!.entries[0].hash, bundle.hashedTerms!.entries[0].hash);
});

// @req INV-14 FR-11
test('descriptions and counts carry no matched text', () => {
  const found = screen('a@x.de b@y.de Zephyrin', full).findings;
  assert.equal(describeFindings(found), 'Contains 2 email addresses and a confidential term');
  assert.deepEqual(countKinds(found), { email: 2, term: 1 });
});

// @req FR-11
test('overlaps resolve to the most specific kind', () => {
  const kinds = screen('DE89 3704 0044 0532 0130 00', full).findings.map(f => f.kind);
  assert.deepEqual(kinds, ['iban']);
});

// @req FR-11
test('performance: 4000 characters in under 5 ms (median), also with a hashed glossary', () => {
  const unit = 'Herr Müller schrieb an anna@firma.de am 12.05.2024 wegen Projekt Aurora, Tel. 0176 12345678. ';
  const text = unit.repeat(Math.ceil(4000 / unit.length)).slice(0, 4000);
  const manyTerms = Array.from({ length: 300 }, (_, i) => ({
    term: `Codename${i} Alpha`,
    category: 'c',
    action: 'warn' as const,
  }));
  const plain: Rules = { ...full, terms: [...glossary, ...manyTerms] };
  const hashed = clientRules(plain, salt);
  for (const [name, rules] of [
    ['plain', plain],
    ['hashed', hashed],
  ] as const) {
    screen(text, rules);
    const times: number[] = [];
    for (let i = 0; i < 25; i++) {
      const t = performance.now();
      screen(text, rules);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(`privacy screen ${name}: median ${times[12].toFixed(2)} ms, max ${times[24].toFixed(2)} ms`);
    assert.ok(times[12] < 5, `${name} median ${times[12]}`);
  }
});

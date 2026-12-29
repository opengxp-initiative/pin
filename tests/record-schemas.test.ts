import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { additiveIssues, recordIssues, recordJsonSchema, recordSpecFor, recordSpecs } from '@pin/core/records';
import { validationMode } from '../apps/server/src/config.ts';
import { validateRecord } from '../apps/server/src/record-validation.ts';
import { rootLogger, setRootLogger } from '../apps/server/src/logging.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { TestService } from './harness.ts';

type Json = Record<string, any>;

/** The smallest instance of a JSON Schema: required fields only, first branch of every union. */
function sample(schema: Json): any {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  if (schema.pattern === '^[0-9a-f]{64}$') return '0'.repeat(64);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'object')
    return Object.fromEntries((schema.required ?? []).map((key: string) => [key, sample(schema.properties[key])]));
  if (type === 'array') return [];
  if (type === 'number' || type === 'integer') return schema.minimum ?? 1;
  if (type === 'boolean') return true;
  if (type === 'null') return null;
  return 'x';
}

const jsonSchema = (kind: string) => recordJsonSchema(recordSpecFor(kind)!.schema) as Json;

// @req FR-23
test('every kind round-trips through its schema and JSON storage', () => {
  assert.ok(recordSpecs.length >= 50);
  for (const spec of recordSpecs) {
    const instance = sample(jsonSchema(spec.kind));
    assert.deepEqual(recordIssues(spec.kind, instance), [], spec.kind);
    const stored = JSON.parse(JSON.stringify(instance));
    assert.deepEqual(recordIssues(spec.kind, stored), [], spec.kind);
    assert.deepEqual(stored, instance, spec.kind);
  }
});

// @req FR-23
test('a missing required field or a wrong type is an issue for every kind', () => {
  for (const spec of recordSpecs) {
    const schema = jsonSchema(spec.kind);
    for (const field of schema.required as string[]) {
      const instance = sample(schema);
      delete instance[field];
      assert.ok(recordIssues(spec.kind, instance).length, `${spec.kind}.${field} missing`);
    }
    assert.ok(recordIssues(spec.kind, { ...sample(schema), id: 7 }).length, `${spec.kind} id type`);
    assert.ok(recordIssues(spec.kind, 'not an object').length, `${spec.kind} non-object`);
  }
});

// @req FR-23
test('extra fields are allowed inside a version, and an unknown kind is an issue', () => {
  const instance = { ...sample(jsonSchema('team')), addedLater: 1 };
  assert.deepEqual(recordIssues('team', instance), []);
  assert.match(recordIssues('no-such-kind', { id: 'x' })[0]!, /unknown record kind/);
});

// @req FR-23
test('every kind named in a store.put or claimOnce call in the server has a schema', async () => {
  const dir = join(import.meta.dirname, '../apps/server/src');
  const kinds = new Set<string>();
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.ts'))) {
    const source = await readFile(join(dir, file), 'utf8');
    for (const match of source.matchAll(/store\.put\(\s*'([a-z-]+)'/g)) kinds.add(match[1]!);
    for (const match of source.matchAll(/claimOnce\(\w+, '([a-z-]+)'/g)) kinds.add(match[1]!);
  }
  assert.ok(kinds.size > 40);
  for (const kind of kinds) assert.ok(recordSpecFor(kind), `${kind} has no record schema`);
});

// @req FR-23 INV-07
test('the protected kinds in the database trigger are protected in the dictionary', () => {
  const trigger = ['source', 'testset', 'evaluation', 'fixture-receipt', 'webhook-receipt', 'usecase-revision'];
  trigger.push('model-revision', 'agent-revision', 'schedule-revision', 'retention-policy-revision');
  for (const kind of trigger) assert.equal(recordSpecFor(kind)?.protection, 'immutable', kind);
  assert.deepEqual(recordSpecFor('run')?.protection, { immutableFields: ['configHash', 'actorId', 'mode'] });
  assert.deepEqual(recordSpecFor('proposal')?.protection, {
    immutableFields: ['digest', 'destination', 'sourceDigests'],
  });
  const deletable = recordSpecs.filter(spec => spec.deletion === 'guard-allows').map(spec => spec.kind);
  assert.deepEqual(deletable.sort(), ['credential', 'delivery', 'idempotency']);
  const sealed = recordSpecs.filter(spec => spec.encryptedFields.length).map(spec => spec.kind);
  assert.deepEqual(sealed.sort(), ['conversation', 'idempotency', 'run']);
});

// @req FR-23
test('strict mode refuses an invalid record or unknown kind before it reaches the table', async () => {
  const service = await TestService.start();
  try {
    const { store } = service.c;
    service.c.store.validation = 'strict';
    await assert.rejects(store.put('team', { id: 'bad-team', name: 7 }, demoScope), /Invalid team record: name/);
    await assert.rejects(store.put('mystery', { id: 'm1' }, demoScope), /unknown record kind/);
    assert.equal(await store.get('team', 'bad-team', demoScope), undefined);
    const team = { id: 'good-team', name: 'Synthetic', createdAt: new Date().toISOString(), createdBy: 'admin' };
    await store.put('team', team, demoScope);
    assert.deepEqual(await store.get('team', 'good-team', demoScope), team);
    // A claim of a schedule slot is validated too, not only store.put.
    assert.throws(() => validateRecord('schedule-firing', { id: 'f1' }, 'strict'), /Invalid schedule-firing record/);
  } finally {
    service.c.store.validation = 'warn';
    await service.close();
  }
});

// @req FR-23
test('warn mode lets the write through and logs paths, not values, once', () => {
  const lines: string[] = [];
  const log = { warn: (fields: object, msg: string) => lines.push(JSON.stringify({ msg, ...fields })) };
  const previous = rootLogger();
  setRootLogger(log as any);
  try {
    const secret = { id: 'w1', name: 'SECRET-VALUE-42' };
    validateRecord('team', secret, 'warn');
    validateRecord('team', secret, 'warn');
  } finally {
    setRootLogger(previous as any);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /"msg":"record.invalid".*"kind":"team"/);
  assert.ok(!lines[0]!.includes('SECRET-VALUE-42'));
});

// @req FR-23
test('validation mode is strict under tests, warn otherwise, and an explicit setting wins', () => {
  assert.equal(validationMode({}), 'warn');
  assert.equal(validationMode({ NODE_TEST_CONTEXT: 'child' }), 'strict');
  assert.equal(validationMode({ NODE_ENV: 'production', PIN_RECORD_VALIDATION: 'strict' }), 'strict');
  assert.equal(validationMode({ NODE_TEST_CONTEXT: 'child', PIN_RECORD_VALIDATION: 'warn' }), 'warn');
  assert.equal(validationMode({ PIN_RECORD_VALIDATION: 'nonsense' }), 'warn');
});

// @req FR-23
test('schema evolution inside a version is additive only', () => {
  const base = { type: 'object', properties: { a: { type: 'string' }, s: { enum: ['x'] } }, required: ['a'] };
  const grown = { ...base, properties: { ...base.properties, b: { type: 'number' }, s: { enum: ['x', 'y'] } } };
  assert.deepEqual(additiveIssues(base, grown), []);
  const removed = { ...base, properties: { s: base.properties.s }, required: [] };
  assert.match(additiveIssues(base, removed)[0]!, /a: field removed/);
  assert.match(additiveIssues(base, { ...grown, required: ['a', 'b'] })[0]!, /b: became required/);
  const retyped = { ...base, properties: { ...base.properties, a: { type: 'number' } } };
  assert.match(additiveIssues(base, retyped)[0]!, /a: changed/);
  const narrowed = { ...base, properties: { ...base.properties, s: { enum: ['y'] } } };
  assert.match(additiveIssues(base, narrowed)[0]!, /enum lost/);
});

// @req FR-23
test('the generated data dictionary is in sync with the schemas', async () => {
  const run = promisify(execFile);
  const { stdout } = await run('npx', ['tsx', 'scripts/generate-data-dictionary.ts', '--check'], {
    cwd: join(import.meta.dirname, '..'),
  });
  assert.match(stdout, /current/);
});

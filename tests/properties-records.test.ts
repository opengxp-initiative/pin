import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { recordIssues, recordJsonSchema, recordSpecFor, recordSpecs } from '@pin/core/records';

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

const minimal = new Map(recordSpecs.map(spec => [spec.kind, sample(recordJsonSchema(spec.schema) as Json) as Json]));
const kind = fc.constantFrom(...recordSpecs.map(spec => spec.kind));
const extras = fc.dictionary(fc.stringMatching(/^extra[A-Za-z]{1,6}$/), fc.jsonValue({ maxDepth: 3 }), { maxKeys: 4 });

// @req INV-02
test('property: a valid record stays valid and unchanged through JSON storage with any added fields', () => {
  fc.assert(
    fc.property(kind, extras, (name, added) => {
      const instance = { ...added, ...minimal.get(name)! };
      assert.deepEqual(recordIssues(name, instance), [], name);
      const stored = JSON.parse(JSON.stringify(instance));
      assert.deepEqual(recordIssues(name, stored), [], name);
      assert.deepEqual(recordSpecFor(name)!.schema.parse(stored), stored, 'parsing keeps every field');
    }),
    { numRuns: 300 },
  );
});

// @req INV-02
test('property: any required field replaced by a random JSON value is judged without throwing or echoing values', () => {
  fc.assert(
    fc.property(kind, fc.nat(), fc.jsonValue({ maxDepth: 2 }), (name, pick, junk) => {
      const base = minimal.get(name)!;
      const fields = Object.keys(base);
      const field = fields[pick % fields.length]!;
      const marker = 'MARKER-' + pick;
      const instance = { ...base, [field]: { junk, marker } };
      const issues = recordIssues(name, instance);
      assert.ok(Array.isArray(issues));
      for (const line of issues) assert.ok(!line.includes(marker), 'issue text carries paths, never values');
      // The schema decides; a second pass over the same data agrees.
      assert.deepEqual(recordIssues(name, instance), issues);
    }),
    { numRuns: 300 },
  );
});

// @req INV-02
test('property: arbitrary JSON in place of a record is refused for every kind, never thrown on', () => {
  fc.assert(
    fc.property(kind, fc.jsonValue({ maxDepth: 3 }), (name, value) => {
      const issues = recordIssues(name, value);
      const looksLikeRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
      if (!looksLikeRecord) assert.ok(issues.length > 0, 'only objects can be records');
    }),
    { numRuns: 300 },
  );
});

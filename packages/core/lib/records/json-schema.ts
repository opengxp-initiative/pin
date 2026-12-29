import { z } from 'zod';

type Node = Record<string, unknown>;

/**
 * JSON Schema of a record schema in the form the released data dictionary uses. zod 4.6 writes a nullable type as
 * `type: [T, "null"]` and a discriminated union as `oneOf`; zod 4.1, which produced the released files, wrote
 * `anyOf: [{T}, {type: "null"}]` and `anyOf`. Both pairs validate the same documents, so the older spelling is kept
 * and released versions stay byte-identical across zod upgrades.
 */
export function recordJsonSchema(schema: z.ZodType, io: 'input' | 'output' = 'output') {
  return stable(z.toJSONSchema(schema, { unrepresentable: 'any', io })) as Node;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  const node = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, stable(child)])) as Node;
  if ('oneOf' in node) {
    const { oneOf, ...rest } = node;
    return { ...rest, anyOf: oneOf };
  }
  if (Array.isArray(node.type) && node.type.length === 2 && node.type.includes('null')) {
    const { type, ...rest } = node;
    return { anyOf: [{ type: type.find(t => t !== 'null'), ...rest }, { type: 'null' }] };
  }
  return node;
}

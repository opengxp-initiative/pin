type Json = Record<string, any>;

const ANNOTATIONS = new Set(['$id', '$schema', 'title', 'description', 'x-pin', 'default', 'examples']);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const strip = (schema: Json) => Object.fromEntries(Object.entries(schema).filter(([key]) => !ANNOTATIONS.has(key)));

/**
 * Why `next` is not an additive evolution of `previous`. Within one schema version a record may gain optional
 * fields and wider enums; anything else (removed or retyped field, newly required field, narrowed enum) needs a new
 * version, because records already stored under the old schema would stop validating.
 */
export function additiveIssues(previous: Json, next: Json, path = '(record)'): string[] {
  const [a, b] = [strip(previous), strip(next)];
  if (same(a, b)) return [];
  if (a.properties && b.properties) return objectIssues(a, b, path);
  if (Array.isArray(a.enum) && Array.isArray(b.enum))
    return a.enum.every((value: unknown) => b.enum.includes(value)) ? [] : [`${path}: enum lost a value`];
  if (a.items && b.items) return additiveIssues(a.items, b.items, `${path}[]`);
  for (const key of ['anyOf', 'oneOf'])
    if (Array.isArray(a[key]) && Array.isArray(b[key]))
      return b[key].length < a[key].length
        ? [`${path}: ${key} lost a branch`]
        : a[key].flatMap((branch: Json, index: number) => additiveIssues(branch, b[key][index], `${path}|${index}`));
  return [`${path}: changed`];
}

function objectIssues(a: Json, b: Json, path: string) {
  const issues: string[] = [];
  for (const [field, schema] of Object.entries(a.properties as Record<string, Json>)) {
    const successor = b.properties[field];
    if (!successor) issues.push(`${path}.${field}: field removed`);
    else issues.push(...additiveIssues(schema, successor, `${path}.${field}`));
  }
  const required = new Set<string>(a.required ?? []);
  for (const field of b.required ?? []) if (!required.has(field)) issues.push(`${path}.${field}: became required`);
  if (a.additionalProperties !== undefined && !same(a.additionalProperties, b.additionalProperties))
    issues.push(`${path}: additionalProperties changed`);
  return issues;
}

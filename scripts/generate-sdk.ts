import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specPath = resolve(root, 'docs/api/openapi.json');
const outputDir = resolve(root, 'packages/sdk');
const check = process.argv.includes('--check');

type Schema = Record<string, any>;
type Operation = {
  operationId: string;
  method: string;
  path: string;
  args: string[];
  body?: string;
  bodyField?: string;
  response: string;
  query: string[];
  pathParams: Record<string, string>;
  argTypes: Record<string, string>;
  defaults: Record<string, string | number | boolean>;
  wrapsBody: boolean;
  planned: boolean;
  stream: boolean;
};

function typeFor(schema: Schema, required = false): string {
  if (schema.$ref) return schema.$ref.split('/').at(-1)!;
  if (schema.enum) return schema.enum.map((value: string) => JSON.stringify(value)).join(' | ');
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.type === 'array') return `${typeFor(schema.items)}[]`;
  if (Array.isArray(schema.type))
    return schema.type.map((type: string) => (type === 'null' ? 'null' : typeFor({ ...schema, type }))).join(' | ');
  if (schema.type === 'object' || schema.properties) {
    const properties = Object.entries(schema.properties ?? {}).map(([name, property]) => {
      const optional = !(schema.required ?? []).includes(name);
      return `  ${JSON.stringify(name)}${optional ? '?' : ''}: ${typeFor(property as Schema)};`;
    });
    return properties.length ? `\n{\n${properties.join('\n')}\n}` : 'Record<string, unknown>';
  }
  if (schema.type === 'string') return 'string';
  if (schema.type === 'integer' || schema.type === 'number') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  return 'unknown';
}

function operationsFrom(spec: Schema): Operation[] {
  const operations: Operation[] = [];
  for (const [path, pathItem] of Object.entries(spec.paths as Record<string, Schema>)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const item = pathItem[method];
      if (!item?.operationId) continue;
      operations.push({
        operationId: item.operationId,
        method: method.toUpperCase(),
        path,
        args: item['x-sdk-args'] ?? [],
        body: item['x-sdk-body'],
        bodyField: item['x-sdk-body-field'],
        response: item['x-sdk-response'] ?? 'unknown',
        query: item['x-sdk-query'] ?? [],
        pathParams: item['x-sdk-path-params'] ?? {},
        argTypes: item['x-sdk-arg-types'] ?? {},
        defaults: item['x-sdk-defaults'] ?? {},
        wrapsBody: item['x-sdk-wrap-body'] === true,
        planned: item['x-planned'] === true,
        stream: item['x-sdk-stream'] === true,
      });
    }
  }
  return operations;
}

function parameterType(operation: Operation, arg: string): string {
  if (operation.argTypes[arg]) return operation.argTypes[arg];
  if (operation.pathParams && Object.values(operation.pathParams).includes(arg)) return 'string';
  if (operation.query.includes(arg)) return 'number';
  if (operation.body && arg === 'input') return operation.body;
  return 'string';
}

function methodSource(operation: Operation): string {
  const { operationId, args, response, body, bodyField, pathParams, query, wrapsBody } = operation;
  const parameters = args
    .map(
      arg =>
        `${arg}: ${parameterType(operation, arg)}${arg in operation.defaults ? ` = ${JSON.stringify(operation.defaults[arg])}` : ''}`,
    )
    .join(', ');
  const paths = Object.entries(pathParams)
    .map(([key, arg]) => `${JSON.stringify(key)}: ${arg}`)
    .join(', ');
  const queryArgs = query.map(arg => `${JSON.stringify(arg)}: ${arg}`).join(', ');
  let request = '';
  if (body) {
    if (operationId === 'login') request = `body: { username, password }`;
    else if (bodyField) request = `body: { ${bodyField} }`;
    else if (wrapsBody) request = `body: { bundle }`;
    else request = 'body: input';
  }
  const options = [paths && `path: { ${paths} }`, queryArgs && `query: { ${queryArgs} }`, request]
    .filter(Boolean)
    .join(', ');
  return `  ${operationId}(${parameters}): Promise<${response}> {\n    return this.request(${JSON.stringify(operationId)}${options ? `, { ${options} }` : ''});\n  }`;
}

function renderClient(version: string, operations: Operation[], schemaNames: string[]): string {
  const map = operations
    .map(
      operation =>
        `  ${JSON.stringify(operation.operationId)}: { method: ${JSON.stringify(operation.method)}, path: ${JSON.stringify(operation.path)}${operation.planned ? ', planned: true' : ''} }`,
    )
    .join(',\n');
  const wrappers = operations
    .filter(operation => !operation.stream)
    .map(methodSource)
    .join('\n\n');
  const referencedTypes = operations
    .flatMap(operation => [operation.body, operation.response])
    .flatMap(type => type?.replace(/\[\]$/, ''));
  const importedTypes = [
    ...new Set([...referencedTypes, 'Error', 'Event'].filter(type => schemaNames.includes(type!))),
  ];
  const importSpecifiers = importedTypes.map(type => (type === 'Error' ? 'Error as ApiErrorEnvelope' : type));
  const responseMap = operations
    .map(operation => `  ${JSON.stringify(operation.operationId)}: ${operation.response};`)
    .join('\n');
  return `/* Generated by scripts/generate-sdk.ts from docs/api/openapi.json. Do not edit. */
import type { ${importSpecifiers.join(', ')} } from './types.js';
import { readSse } from './lib/stream.ts';

export const API_SCHEMA_VERSION = ${JSON.stringify(version)};
export type OperationId = keyof typeof operationRoutes;
export interface OperationResponses {
${responseMap}
}
export const operationRoutes = {
${map}
} as const;
export type RequestOptions = { path?: Record<string, string>; query?: Record<string, string | number | undefined>; body?: unknown };

export class PinApiError extends Error {
  readonly status: number;
  readonly payload: unknown;
  readonly error?: ApiErrorEnvelope;
  constructor(status: number, message: string, payload: unknown) {
    super(message);
    this.status = status;
    this.payload = payload;
    this.error = payload && typeof payload === 'object' && 'error' in payload && 'code' in payload && 'requestId' in payload ? payload as ApiErrorEnvelope : undefined;
  }
}

export class PinClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetcher: typeof fetch;
  constructor(baseUrl: string, token?: string, fetcher: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\\/$/, '');
    this.token = token;
    this.fetcher = fetcher;
  }

${wrappers}

  async request<K extends OperationId>(operationId: K, options: RequestOptions = {}): Promise<OperationResponses[K]> {
    const route = operationRoutes[operationId];
    let path: string = route.path;
    for (const [key, value] of Object.entries(options.path ?? {})) path = path.replace(\`{\${key}}\`, encodeURIComponent(value));
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = \`Bearer \${this.token}\`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await this.fetcher(url, { method: route.method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    const payload = await this.readPayload(response);
    if (!response.ok) throw this.failure(response.status, response.statusText, payload);
    return payload as OperationResponses[K];
  }

  /** Follows a run's trail events over SSE. Resume by passing the last seen seq as \`after\`; abort with \`signal\`. */
  async *streamRunEvents(runId: string, options: { after?: number; signal?: AbortSignal } = {}): AsyncGenerator<Event> {
    const url = new URL(this.baseUrl + operationRoutes.streamRunEvents.path.replace('{id}', encodeURIComponent(runId)));
    url.searchParams.set('after', String(options.after ?? 0));
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (this.token) headers.Authorization = \`Bearer \${this.token}\`;
    const response = await this.fetcher(url, { method: 'GET', headers, signal: options.signal });
    if (!response.ok) throw this.failure(response.status, response.statusText, await this.readPayload(response));
    if (!response.body) throw new PinApiError(502, 'Event stream has no body', undefined);
    for await (const message of readSse(response.body)) {
      if (message.event === 'error') {
        const payload = JSON.parse(message.data) as { error?: string; code?: string };
        throw this.failure(Number(payload.code?.replace('PIN_', '')) || 500, 'Event stream failed', payload);
      }
      yield JSON.parse(message.data) as Event;
    }
  }

  private async readPayload(response: Response): Promise<unknown> {
    const text = await response.text();
    try { return text ? JSON.parse(text) : undefined; } catch { return text; }
  }

  private failure(status: number, statusText: string, payload: unknown): PinApiError {
    const message = payload && typeof payload === 'object' && 'error' in payload ? String((payload as { error: unknown }).error) : statusText || 'Pin API request failed';
    return new PinApiError(status, message, payload);
  }
}

`;
}

async function writeOrCheck(path: string, content: string): Promise<void> {
  content =
    content
      .split('\n')
      .map(line => line.trimEnd())
      .join('\n')
      .trimEnd() + '\n';
  if (check) {
    const current = await readFile(path, 'utf8').catch(() => '');
    if (current !== content) throw new Error(`${path} is stale. Run npm run generate --workspace @pin/sdk.`);
  } else {
    await writeFile(path, content);
  }
}

const spec = JSON.parse(await readFile(specPath, 'utf8'));
const schemas = Object.entries(spec.components.schemas as Record<string, Schema>);
const types = `/* Generated by scripts/generate-sdk.ts from docs/api/openapi.json. Do not edit. */\n${schemas.map(([name, schema]) => `export type ${name} = ${typeFor(schema)};`).join('\n\n')}\n`;
const operations = operationsFrom(spec);
const client = renderClient(
  spec.info.version,
  operations,
  schemas.map(([name]) => name),
);
await mkdir(outputDir, { recursive: true });
await writeOrCheck(resolve(outputDir, 'types.ts'), types);
await writeOrCheck(resolve(outputDir, 'client.ts'), client);

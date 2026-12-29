import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolOutcome {
  text: string;
  isError: boolean;
  args: Record<string, unknown>;
}

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
};

const maxToolExecutions = 4;
const maxResultChars = 20000;

/**
 * Pin broker tools for the in-house loop: fixed schemas, sequential execution, a hard execution count,
 * and every failure returned to the model as an error result rather than thrown past the Trail.
 */
export class LoopTools {
  private executions = 0;
  private readonly byName: Map<string, ToolDefinition>;

  constructor(tools: ToolDefinition[]) {
    this.byName = new Map(tools.map(tool => [tool.name, tool]));
  }

  /** OpenAI `tools` array; undefined when the run has no tools so the request carries none. */
  specs() {
    if (!this.byName.size) return undefined;
    return [...this.byName.values()].map(tool => ({
      type: 'function' as const,
      function: { name: tool.name, description: tool.description, parameters: plainSchema(tool.parameters) },
    }));
  }

  async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
    const args = parseArgs(call.function.arguments);
    const tool = this.byName.get(call.function.name);
    if (!tool) return failure(`Tool ${call.function.name} is not granted to this run`, args);
    if (++this.executions > maxToolExecutions) return failure('Tool execution limit reached', args);
    const invalid = validate(plainSchema(tool.parameters) as Schema, args, 'arguments');
    if (invalid) return failure(invalid, args);
    try {
      const result = await tool.execute(call.id, args as never, signal, undefined, undefined as never);
      const text = result.content
        .map(block => (block.type === 'text' ? block.text : `[${block.type} omitted]`))
        .join('\n');
      return { text: text.slice(0, maxResultChars), isError: false, args };
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error), args);
    }
  }
}

function failure(text: string, args: Record<string, unknown>): ToolOutcome {
  return { text, isError: true, args };
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : { invalid: raw };
  } catch {
    return { invalid: raw.slice(0, 200) };
  }
}

/** TypeBox schemas are JSON Schema plus symbol keys; JSON round-trip leaves the portable part. */
function plainSchema(schema: unknown) {
  return JSON.parse(JSON.stringify(schema ?? { type: 'object', properties: {} }));
}

/** The JSON Schema subset broker tools use; unknown properties are refused rather than passed through. */
function validate(schema: Schema, value: unknown, path: string): string | undefined {
  if (schema.type === 'object') return validateObject(schema, value, path);
  if (schema.type === 'string') return validateString(schema, value, path);
  if (schema.type === 'number' || schema.type === 'integer') return validateNumber(schema, value, path);
  if (schema.type === 'boolean') return typeof value === 'boolean' ? undefined : `${path} must be a boolean`;
  return `${path} uses an unsupported schema type`;
}

function validateObject(schema: Schema, value: unknown, path: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${path} must be an object`;
  const record = value as Record<string, unknown>;
  const properties = schema.properties ?? {};
  // Own members only: `constructor` or `__proto__` are not declared just because every object inherits them.
  for (const key of Object.keys(record)) if (!Object.hasOwn(properties, key)) return `${path}.${key} is not allowed`;
  for (const key of schema.required ?? [])
    if (!Object.hasOwn(record, key) || record[key] === undefined) return `${path}.${key} is required`;
  for (const [key, child] of Object.entries(properties))
    if (record[key] !== undefined) {
      const error = validate(child, record[key], `${path}.${key}`);
      if (error) return error;
    }
  return undefined;
}

function validateString(schema: Schema, value: unknown, path: string) {
  if (typeof value !== 'string') return `${path} must be a string`;
  if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short`;
  if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is too long`;
  if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value))
    return `${path} does not match the required pattern`;
  return undefined;
}

function validateNumber(schema: Schema, value: unknown, path: string) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} must be a number`;
  if (schema.type === 'integer' && !Number.isInteger(value)) return `${path} must be an integer`;
  if (schema.minimum !== undefined && value < schema.minimum) return `${path} is too small`;
  if (schema.maximum !== undefined && value > schema.maximum) return `${path} is too large`;
  return undefined;
}

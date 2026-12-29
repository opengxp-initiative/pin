interface Issue {
  path?: (string | number)[];
  message?: string;
}

const fieldNames: Record<string, string> = {
  input: 'message',
  usecaseId: 'use case',
  preset: 'assistant',
};

export function readableError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return validationSentence(raw) ?? connectionSentence(error, raw) ?? raw;
}

// A failed fetch is a network problem; a 502/503/504 means the service is not answering.
export function isConnectionError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return [502, 503, 504].includes(status);
  const raw = error instanceof Error ? error.message : String(error);
  return (
    error instanceof TypeError || /load failed|failed to fetch|networkerror|network request|fetch failed/i.test(raw)
  );
}

export function isUnauthorized(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 401;
}

function connectionSentence(error: unknown, raw: string): string | undefined {
  if (!isConnectionError(error)) return undefined;
  return /load failed|failed to fetch|fetch failed|networkerror/i.test(raw) || !raw
    ? 'Pin could not reach the service. Check the connection and try again.'
    : raw;
}

// Zod issues arrive as a JSON array in the error message; show one calm sentence instead.
function validationSentence(raw: string): string | undefined {
  if (!raw.trimStart().startsWith('[')) return undefined;
  let issues: Issue[];
  try {
    issues = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(issues) || !issues.length || !issues.every(issue => issue && typeof issue === 'object'))
    return undefined;
  const fields = [...new Set(issues.map(issue => String(issue.path?.[0] ?? '')).filter(Boolean))];
  const names = fields.map(field => fieldNames[field] ?? field);
  return names.length
    ? `Pin could not accept this request. Please check: ${names.join(', ')}.`
    : 'Pin could not accept this request. Please check the details and try again.';
}

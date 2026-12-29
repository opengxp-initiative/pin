import type { ExtractionConfig } from './config.ts';
import { requireValue } from './store.ts';
import type { Extracted } from './extraction-client.ts';
import { InternalService } from './internal-service.ts';

const marked = /(?<!\\)\[((?:[^[\]\\]|\\.)*)\]\{\.(insertion|deletion)\s+author="([^"]*)"\s+date="([^"]*)"\}/g;

// Optional pandoc server (GPL-2.0-or-later, separate container, never linked) that reads DOCX tracked changes,
// which mammoth silently flattens. Output keeps insertions and deletions visible with author and date.
export class PandocClient {
  constructor(
    private baseUrl: string,
    private settings: ExtractionConfig,
  ) {}

  /** The pandoc server the server is configured with (PIN_PANDOC_URL), if any. */
  static configured(settings: ExtractionConfig): PandocClient | undefined {
    return settings.pandocUrl ? new PandocClient(settings.pandocUrl.replace(/\/+$/, ''), settings) : undefined;
  }

  async docx(raw: Buffer): Promise<Extracted> {
    const answer = await this.service.call('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        text: raw.toString('base64'),
        from: 'docx',
        to: 'markdown',
        wrap: 'none',
        'track-changes': 'all',
      }),
    });
    requireValue(answer.ok, `Pandoc service refused the document (${answer.status})`, 502);
    const output = (answer.json() as { output?: unknown } | null)?.output;
    requireValue(typeof output === 'string', 'Pandoc returned no text', 502);
    return readable(output, await this.version());
  }

  private async version() {
    try {
      // Provenance text: a short answer within a short time, else unknown.
      const service = new InternalService('Pandoc service', this.baseUrl, { timeoutMs: 5000, maxBytes: 100 });
      return (await service.call('/version')).text.trim() || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private get service() {
    const { timeoutMs, maxResponseBytes: maxBytes } = this.settings;
    return new InternalService('Pandoc service', this.baseUrl, { timeoutMs, maxBytes });
  }
}

export function readable(markdown: string, version: string): Extracted {
  let changes = 0;
  const text = markdown.replace(marked, (_m, body, kind, author, date) => {
    changes++;
    return `[${kind} by ${author}, ${date}: ${body}]`;
  });
  return {
    text,
    extraction: `pandoc@${version}/track-changes`,
    info: {
      engine: 'pandoc',
      version,
      ocrUsed: false,
      language: null,
      confidence: null,
      lowConfidence: false,
      pages: null,
      trackedChanges: changes,
    },
  };
}

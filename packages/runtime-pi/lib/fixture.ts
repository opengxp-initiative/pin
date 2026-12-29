import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';

export interface FixtureRecord {
  id: string;
  name: string;
  title?: string;
  status: string;
  revision: number;
  digest: string;
  content?: string;
}

export interface FixtureWrite {
  recordId: string;
  content: string;
  commandId: string;
  expectedDigest: string;
  /** Set only after a receipt query proved this command ID has no receipt. */
  retryAfterReconciliation?: boolean;
}

export interface FixtureReceipt {
  commandId: string;
  status: 'succeeded' | 'failed' | 'uncertain';
  record?: FixtureRecord;
  digest?: string;
  error?: string;
}

export class FixtureConnector {
  private readonly base: string;
  private readonly browserExecutablePath?: string;
  private readonly browserWsEndpoint?: string;
  private readonly attempted = new Set<string>();

  /** The browser runs in a separate container (`browserWsEndpoint`); a local executable is for development only. */
  constructor(options: string | { baseUrl: string; browserExecutablePath?: string; browserWsEndpoint?: string }) {
    const base = new URL(typeof options === 'string' ? options : options.baseUrl);
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      base.pathname !== '/'
    ) {
      throw new Error('Fixture base must be a fixed HTTP service origin');
    }
    this.base = base.origin;
    this.browserExecutablePath = typeof options === 'string' ? undefined : options.browserExecutablePath;
    const ws = typeof options === 'string' ? undefined : options.browserWsEndpoint;
    if (ws && !['ws:', 'wss:'].includes(new URL(ws).protocol)) throw new Error('Browser endpoint must be ws: or wss:');
    this.browserWsEndpoint = ws || undefined;
  }

  async lookup(recordId: string): Promise<FixtureRecord> {
    this.validateId(recordId);
    const response = await this.fetchFixed(`/records/${recordId}`);
    if (!response.ok) throw new Error(`Fixture lookup rejected (${response.status})`);
    const result = JSON.parse(await this.readBounded(response)) as FixtureRecord;
    if (result.id !== recordId || typeof result.digest !== 'string') throw new Error('Invalid fixture lookup receipt');
    return result;
  }

  async write(input: FixtureWrite): Promise<FixtureReceipt> {
    this.validateId(input.recordId);
    this.validateId(input.commandId);
    if (this.attempted.has(input.commandId) && !input.retryAfterReconciliation)
      throw new Error('Command already attempted; reconcile its receipt before continuation');
    if (Buffer.byteLength(input.content) > 16000 || !/^[a-f0-9]{64}$/.test(input.expectedDigest))
      throw new Error('Invalid bounded fixture write');
    this.attempted.add(input.commandId);
    try {
      const response = await this.fetchFixed(`/records/${input.recordId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commandId: input.commandId,
          content: input.content,
          expectedDigest: input.expectedDigest,
        }),
      });
      if (response.status >= 400 && response.status < 500)
        return { commandId: input.commandId, status: 'failed', error: `Fixture write rejected (${response.status})` };
      if (!response.ok)
        return {
          commandId: input.commandId,
          status: 'uncertain',
          error: 'Fixture write returned no definitive receipt',
        };
      const receipt = JSON.parse(await this.readBounded(response)) as FixtureReceipt;
      const digest = createHash('sha256').update(input.content).digest('hex');
      if (
        receipt.commandId !== input.commandId ||
        receipt.status !== 'succeeded' ||
        receipt.record?.id !== input.recordId ||
        receipt.digest !== digest ||
        receipt.record.digest !== digest ||
        receipt.record.content !== input.content
      ) {
        return {
          commandId: input.commandId,
          status: 'uncertain',
          error: 'Fixture write receipt could not be verified',
        };
      }
      return receipt;
    } catch {
      return {
        commandId: input.commandId,
        status: 'uncertain',
        error: 'Fixture write outcome is unknown; blind retry is blocked',
      };
    }
  }

  /** Returns the retained receipt, null when the service definitively has none, and throws when the outcome cannot be learned. */
  async receipt(commandId: string): Promise<FixtureReceipt | null> {
    this.validateId(commandId);
    const response = await this.fetchFixed(`/receipts/${commandId}`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Fixture receipt query inconclusive (${response.status})`);
    const receipt = JSON.parse(await this.readBounded(response)) as FixtureReceipt;
    if (receipt.commandId !== commandId) throw new Error('Fixture receipt belongs to another command');
    return receipt;
  }

  async browserRead(): Promise<{ url: string; text: string; isolation: string }> {
    const url = `${this.base}/browser`;
    const browser = await this.openBrowser();
    try {
      const context = await browser.newContext({
        javaScriptEnabled: false,
        serviceWorkers: 'block',
        acceptDownloads: false,
        permissions: [],
      });
      await context.route('**/*', async route => {
        const request = route.request();
        if (
          request.url() !== url ||
          request.method() !== 'GET' ||
          request.resourceType() !== 'document' ||
          request.redirectedFrom()
        ) {
          await route.abort('blockedbyclient');
          return;
        }
        try {
          const response = await this.fetchFixed('/browser');
          if (!response.ok) throw new Error('Fixture browser destination rejected');
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: await this.readBounded(response),
            headers: {
              'content-security-policy': "default-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'",
            },
          });
        } catch {
          await route.abort('blockedbyclient');
        }
      });
      const page = await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      if (page.url() !== url) throw new Error('Fixture browser destination changed');
      const text = await page.locator('body').innerText({ timeout: 5000 });
      return {
        url,
        text: text.slice(0, 16000),
        isolation: 'Fresh Chromium context; script, subresources, downloads, service workers and redirects blocked',
      };
    } finally {
      await browser.close();
    }
  }

  /** Routing runs in this process: the remote browser never needs network access to the fixture. */
  private async openBrowser() {
    if (this.browserWsEndpoint) return chromium.connect(this.browserWsEndpoint, { timeout: 10000 });
    if (this.browserExecutablePath)
      return chromium.launch({ headless: true, executablePath: this.browserExecutablePath });
    throw new Error('Browser tool unavailable: set PIN_BROWSER_WS_ENDPOINT to the browser container');
  }

  private async fetchFixed(path: string, options: RequestInit = {}) {
    const response = await fetch(`${this.base}${path}`, {
      ...options,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (response.status >= 300 && response.status < 400) throw new Error('Fixture redirects are forbidden');
    return response;
  }

  private async readBounded(response: Response) {
    if (!response.body) throw new Error('Empty fixture response');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65536) throw new Error('Fixture response exceeds limit');
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      await reader.cancel();
    }
  }

  private validateId(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id))
      throw new Error('Fixture identifier contains a forbidden destination or path');
  }
}

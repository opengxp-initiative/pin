/** An internal service's answer, read whole within the byte cap. The text is untrusted data, never shown as is. */
export interface ServiceAnswer {
  status: number;
  ok: boolean;
  /** The declared media type (`content-type`), empty when none. */
  type: string;
  text: string;
  /** The text as JSON; 502 when it is not JSON. */
  json(): unknown;
}

export interface ServiceLimits {
  /** For the whole exchange: connecting, the answer's headers and its body. */
  timeoutMs: number;
  /** Largest answer read, in bytes; a declared or actual larger one is refused. */
  maxBytes: number;
}

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/**
 * A service this server calls on its private network that parses untrusted input or guards egress: the extraction
 * worker, the Docling and pandoc sidecars and the egress gateway's health. Their answers are data, so every call is
 * hardened the same way: redirects are refused, one timeout covers the whole exchange, the answer is read within a
 * byte cap (declared length and actual bytes), and failures are reported in this server's words, named after the
 * service, with 504 for a timeout and 502 otherwise. Interpreting a refusal is the caller's job (`ok`, `status`).
 */
export class InternalService {
  constructor(
    readonly name: string,
    private baseUrl: string,
    private limits: ServiceLimits,
    private headers: Record<string, string> = {},
  ) {}

  async call(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
    const signal = AbortSignal.timeout(this.limits.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        ...init,
        headers: { ...this.headers, ...init.headers },
        redirect: 'error',
        signal,
      });
    } catch (error) {
      throw this.unreachable(error);
    }
    const text = await this.read(response);
    const name = this.name;
    return {
      status: response.status,
      ok: response.ok,
      type: response.headers.get('content-type') ?? '',
      text,
      json() {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw fail(`${name} returned invalid JSON`, 502);
        }
      },
    } satisfies ServiceAnswer;
  }

  private async read(response: Response) {
    const limit = this.limits.maxBytes;
    const tooLarge = () => fail(`${this.name} answer too large`, 502);
    if (Number(response.headers.get('content-length') ?? 0) > limit) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > limit) {
          await response.body?.cancel().catch(() => undefined);
          throw tooLarge();
        }
        chunks.push(chunk);
      }
    } catch (error: any) {
      if (error?.statusCode) throw error;
      throw this.unreachable(error);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private unreachable(error: any) {
    const timedOut = error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError';
    return fail(timedOut ? `${this.name} timed out` : `${this.name} unavailable`, timedOut ? 504 : 502);
  }
}

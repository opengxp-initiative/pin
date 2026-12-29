import { createHash, randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { MockIdp, mockClientId, type Persona } from './oidc-mock.ts';

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export type Landing = { status: number; location: string; params: URLSearchParams; verifier: string };

/** A service plus an in-process OpenID provider, with a helper that plays the browser through each redirect. */
export class Sso {
  static async start() {
    const idp = await MockIdp.start();
    const service = await TestService.start();
    const port = (service.app.server.address() as any).port;
    // The public URL needs the service's port, so the identity settings are set on the running server.
    const config = service.c.config;
    config.publicUrl = `http://127.0.0.1:${port}`;
    config.rateLimits.auth = 100000;
    config.env.PIN_CREDENTIAL_FILE_MOCK = idp.secretFile;
    config.env.PIN_CREDENTIAL_HOSTS_MOCK = '127.0.0.1';
    Object.assign(config.oidc, {
      allowInsecure: true,
      entraAuthority: `${idp.origin}/entra`,
      googleIssuer: `${idp.origin}/google`,
    });
    return new Sso(service, idp);
  }

  private constructor(
    readonly service: TestService,
    readonly idp: MockIdp,
  ) {}

  async close() {
    await this.service.close();
    await this.idp.close();
  }

  get password() {
    return this.service.password;
  }

  /** Admin API call carrying the demo password as the fresh-authentication proof. */
  admin(token: string, method: string, path: string, body: Record<string, unknown> = {}) {
    return this.service.request(method, path, token, {
      reason: 'Synthetic identity setup',
      password: this.password,
      ...body,
    });
  }

  /** A generic OIDC provider pointing at the mock issuer. */
  provider(overrides: Record<string, unknown> = {}) {
    return {
      id: 'idp',
      name: 'Test IdP',
      preset: 'oidc',
      issuer: this.idp.origin + '/oidc',
      clientId: mockClientId,
      credentialRef: 'mock',
      provisioning: 'invite',
      ...overrides,
    };
  }

  async setProvider(adminToken: string, overrides: Record<string, unknown> = {}) {
    const body = this.provider(overrides);
    const created = await this.admin(adminToken, 'POST', '/identity/providers', body);
    if (created.status !== 409) return created;
    return this.admin(adminToken, 'PUT', `/identity/providers/${body.id}`, body);
  }

  /**
   * Browser round trip: Pin start, provider authorize, Pin callback. Returns where Pin sent the browser last
   * (pin://… for the desktop, the web app URL otherwise) and the verifier the client must keep.
   */
  async browse(start: string, persona: Persona, query: Record<string, string> = {}, token?: string): Promise<Landing> {
    this.idp.persona = persona;
    const { verifier, challenge } = pkce();
    const params = new URLSearchParams({ client: 'desktop', challenge, ...query });
    let begin;
    if (start === '/auth/step-up/start') {
      const body = { client: 'desktop', challenge, ...query };
      const started = await this.service.request('POST', start, token, body);
      if (started.status !== 200)
        return { status: started.status, location: '', params: new URLSearchParams(), verifier };
      begin = { status: 302, location: started.body.url as string };
    } else {
      const response = await this.service.app.inject({ method: 'GET', url: `/api/v1${start}?${params}` });
      begin = { status: response.statusCode, location: String(response.headers.location ?? '') };
    }
    if (begin.status !== 302) return { status: begin.status, location: '', params: new URLSearchParams(), verifier };
    const back = await this.idp.authorize(begin.location);
    const callback = new URL(back);
    const done = await this.service.app.inject({ method: 'GET', url: callback.pathname + callback.search });
    const location = String(done.headers.location ?? '');
    return { status: done.statusCode, location, params: new URL(location, 'http://x').searchParams, verifier };
  }

  /** Full login; returns the Pin session token and actor, or the error the callback reported. */
  async login(persona: Persona, query: Record<string, string> = {}) {
    const landing = await this.browse('/auth/oidc/start', persona, { provider: 'idp', ...query });
    return { landing, ...(await this.redeem(landing)) };
  }

  async redeem(landing: Landing, verifier = landing.verifier) {
    const code = landing.params.get('code');
    if (!code) return { status: 0, body: {} as any };
    return this.service.request('POST', '/auth/oidc/redeem', undefined, { code, verifier });
  }
}

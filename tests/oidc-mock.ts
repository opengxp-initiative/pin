import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';

export const mockClientId = 'pin-test-client';
export const mockClientSecret = 'mock-client-secret-0123456789';

/** What the next sign-in at the mock provider looks like. Tests override single fields to break one check. */
export type Persona = {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  extra?: Record<string, unknown>;
  amr?: string[];
  /** Seconds before now at which the person authenticated. */
  authAgeSeconds?: number;
  omitAuthTime?: boolean;
  iss?: string;
  aud?: string;
  nonce?: string;
  /** Seconds from now until the ID token expires (negative: already expired). */
  expiresIn?: number;
  /** Refuse at the authorize endpoint, as a deactivated IdP user would be. */
  deny?: boolean;
};

type Grant = { persona: Persona; nonce: string; challenge: string; prefix: string };

/**
 * An in-process OpenID provider: discovery, JWKS, authorize (signs the person in at once) and token endpoints.
 * Any path prefix is a separate issuer, so it can stand in for Entra tenants and Google too.
 */
export class MockIdp {
  persona: Persona = { sub: 'sub-1' };
  readonly requests: URLSearchParams[] = [];
  private grants = new Map<string, Grant>();
  private counter = 0;

  static async start() {
    const keys = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'mock-key', alg: 'RS256', use: 'sig' };
    const dir = await mkdtemp(join(tmpdir(), 'pin-idp-'));
    const secretFile = join(dir, 'secret');
    await writeFile(secretFile, mockClientSecret, { mode: 0o600 });
    const idp = new MockIdp(keys.privateKey, jwk, dir, secretFile);
    await idp.listen();
    return idp;
  }

  origin = '';
  private server?: Server;
  private constructor(
    private key: CryptoKey,
    private jwk: JWK,
    private dir: string,
    readonly secretFile: string,
  ) {}

  private listen() {
    this.server = createServer((req, res) => void this.handle(req, res));
    return new Promise<void>(resolve =>
      this.server!.listen(0, '127.0.0.1', () => {
        this.origin = `http://127.0.0.1:${(this.server!.address() as any).port}`;
        resolve();
      }),
    );
  }

  async close() {
    this.server?.closeAllConnections();
    await new Promise(resolve => this.server!.close(resolve));
    await rm(this.dir, { recursive: true, force: true });
  }

  /** Plays the browser at the provider: follows the authorization URL and returns the redirect back to Pin. */
  async authorize(url: string) {
    const response = await fetch(url, { redirect: 'manual' });
    return response.headers.get('location') ?? '';
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, this.origin);
    try {
      if (url.pathname === '/jwks') return json(res, { keys: [this.jwk] });
      if (url.pathname.endsWith('/.well-known/openid-configuration')) {
        const prefix = url.pathname.replace('/.well-known/openid-configuration', '');
        return json(res, this.discovery(prefix));
      }
      if (url.pathname.endsWith('/authorize')) return this.authorizeEndpoint(url, res);
      if (url.pathname.endsWith('/token')) return await this.tokenEndpoint(req, res, url.pathname.slice(0, -6));
    } catch (error) {
      console.error('mock idp', error);
    }
    res.writeHead(404).end();
  }

  private discovery(prefix: string) {
    return {
      issuer: this.origin + prefix,
      authorization_endpoint: `${this.origin}${prefix}/authorize`,
      token_endpoint: `${this.origin}${prefix}/token`,
      jwks_uri: `${this.origin}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      end_session_endpoint: `${this.origin}${prefix}/logout`,
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    };
  }

  private authorizeEndpoint(url: URL, res: ServerResponse) {
    const q = url.searchParams;
    this.requests.push(q);
    const redirect = new URL(q.get('redirect_uri')!);
    if (this.persona.deny) {
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('state', q.get('state')!);
      return void res.writeHead(302, { location: redirect.href }).end();
    }
    const code = `code-${++this.counter}`;
    this.grants.set(code, {
      persona: { ...this.persona },
      nonce: q.get('nonce')!,
      challenge: q.get('code_challenge')!,
      prefix: url.pathname.slice(0, -'/authorize'.length),
    });
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', q.get('state')!);
    res.writeHead(302, { location: redirect.href }).end();
  }

  private async tokenEndpoint(req: IncomingMessage, res: ServerResponse, prefix: string) {
    const body = new URLSearchParams(await readBody(req));
    const grant = this.grants.get(body.get('code') ?? '');
    const pkce = createHash('sha256')
      .update(body.get('code_verifier') ?? '')
      .digest('base64url');
    if (
      !grant ||
      body.get('client_secret') !== mockClientSecret ||
      body.get('client_id') !== mockClientId ||
      pkce !== grant.challenge
    )
      return json(res, { error: 'invalid_grant' }, 400);
    this.grants.delete(body.get('code')!);
    json(res, {
      access_token: 'mock-access',
      token_type: 'Bearer',
      expires_in: 300,
      id_token: await this.idToken(grant, prefix),
    });
  }

  /**
   * A back-channel logout token as the provider would POST it. Defaults are valid for issuer `prefix`;
   * tests override claims or the header, or sign with `key` (a key the provider never published).
   */
  logoutToken(
    prefix: string,
    claims: Record<string, unknown>,
    options: { key?: CryptoKey; typ?: string; omitEvents?: boolean } = {},
  ) {
    const now = Math.floor(Date.now() / 1000);
    const events = options.omitEvents ? {} : { events: { 'http://schemas.openid.net/event/backchannel-logout': {} } };
    return new SignJWT({
      iss: this.origin + prefix,
      aud: mockClientId,
      iat: now,
      jti: randomUUID(),
      ...events,
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-key', typ: options.typ ?? 'logout+jwt' })
      .sign(options.key ?? this.key);
  }

  private idToken({ persona: p, nonce, prefix }: Grant, tokenPrefix: string) {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      sub: p.sub,
      nonce: p.nonce ?? nonce,
      name: p.name,
      email: p.email,
      email_verified: p.emailVerified ?? true,
      amr: p.amr,
      ...p.extra,
    };
    if (!p.omitAuthTime) claims.auth_time = now - (p.authAgeSeconds ?? 0);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-key' })
      .setIssuer(p.iss ?? this.origin + (prefix || tokenPrefix))
      .setAudience(p.aud ?? mockClientId)
      .setIssuedAt(now)
      .setExpirationTime(now + (p.expiresIn ?? 300))
      .sign(this.key);
  }
}

const json = (res: ServerResponse, body: unknown, status = 200) =>
  void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

const readBody = (req: IncomingMessage) =>
  new Promise<string>(resolve => {
    let data = '';
    req.on('data', chunk => (data += chunk));
    req.on('end', () => resolve(data));
  });

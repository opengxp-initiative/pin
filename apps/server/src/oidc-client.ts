import * as client from 'openid-client';
import { importPKCS8 } from 'jose';
import { readCredential } from './credentials.ts';
import { requireValue } from './store.ts';
import type { Provider } from './oidc-providers.ts';
import type { Config, CredentialConfig } from './config.ts';

/** The ID token claims Pin reads. Everything else the provider sends is ignored. */
export type Claims = Record<string, unknown> & { iss: string; sub: string };

const cache = new Map<string, { at: number; config: client.Configuration }>();
const cacheMs = 10 * 60_000;

/**
 * Discovery plus client authentication for one provider revision and issuer. The client secret is read from the
 * server's secret file each time the configuration is built and is held only inside the library object.
 */
export async function configurationFor(
  workspace: string,
  provider: Provider,
  issuer: string,
  server: Pick<Config, 'oidc' | 'credentials'>,
) {
  const key = `${workspace}/${provider.id}/${provider.version}/${issuer}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < cacheMs) return hit.config;
  // The secret goes to the token endpoint the issuer's discovery names, so it is bound to the issuer.
  const clientAuth = await clientAuthentication(provider, issuer, server.credentials);
  const execute = server.oidc.allowInsecure ? [client.allowInsecureRequests] : undefined;
  let config: client.Configuration;
  try {
    config = await client.discovery(new URL(issuer), provider.clientId, undefined, clientAuth, { execute });
  } catch {
    requireValue(false, 'Identity provider discovery failed', 502);
  }
  cache.set(key, { at: Date.now(), config });
  return config;
}

async function clientAuthentication(provider: Provider, issuer: string, credentials: CredentialConfig) {
  const secret = await readCredential(credentials, provider.credentialRef, issuer);
  if (provider.authMethod === 'client_secret') return client.ClientSecretPost(secret);
  // private_key_jwt: the secret file holds {"pem": PKCS#8 private key, "alg": "RS256", "kid": "..."}.
  let parsed: { pem?: string; alg?: string; kid?: string } | undefined;
  try {
    parsed = JSON.parse(secret);
  } catch {
    // The parser's own message quotes the start of its input, here the secret, and a 500 is logged with its message.
  }
  requireValue(parsed?.pem, 'Private key credential is invalid', 503);
  const key = await importPKCS8(parsed.pem, parsed.alg ?? 'RS256');
  return client.PrivateKeyJwt({ key: key as CryptoKey, kid: parsed.kid });
}

export type AuthRequest = {
  redirectUri: string;
  state: string;
  nonce: string;
  verifier: string;
  scopes: string[];
  /** Step-up: ask the IdP to authenticate the person again now. */
  reauthenticate: boolean;
  loginHint?: string;
  hd?: string;
};

export const newSecrets = () => ({
  state: client.randomState(),
  nonce: client.randomNonce(),
  verifier: client.randomPKCECodeVerifier(),
});

export const challengeOf = (verifier: string) => client.calculatePKCECodeChallenge(verifier);

export async function authorizationUrl(config: client.Configuration, r: AuthRequest) {
  const parameters: Record<string, string> = {
    redirect_uri: r.redirectUri,
    scope: r.scopes.join(' '),
    state: r.state,
    nonce: r.nonce,
    code_challenge: await challengeOf(r.verifier),
    code_challenge_method: 'S256',
  };
  if (r.reauthenticate) Object.assign(parameters, { prompt: 'login', max_age: '0' });
  if (r.loginHint) parameters.login_hint = r.loginHint;
  if (r.hd) parameters.hd = r.hd;
  return client.buildAuthorizationUrl(config, parameters);
}

/**
 * Exchanges the authorization code and validates the ID token: signature through the provider's JWKS, issuer,
 * audience, expiry and nonce, with PKCE and `state` checked too. Access and refresh tokens are discarded.
 */
export async function exchange(
  config: client.Configuration,
  callbackUrl: URL,
  checks: { state: string; nonce: string; verifier: string },
): Promise<Claims> {
  try {
    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      pkceCodeVerifier: checks.verifier,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    requireValue(claims?.sub && claims.iss, 'Identity provider returned no ID token', 401);
    return claims as unknown as Claims;
  } catch (error: any) {
    if (error?.statusCode) throw error;
    // Library errors can name internals; the caller only learns that sign-in was refused.
    requireValue(false, 'Sign-in was refused by the identity provider or failed validation', 401);
  }
}

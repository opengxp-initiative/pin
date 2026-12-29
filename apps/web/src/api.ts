import { isIdempotentWrite } from '@pin/core';
import { PinClient, operationRoutes, type OperationId } from '@pin/sdk';
import { readableError } from './errors';
import { isBackground } from './activity';
import { offerFiles } from './files';
import { mismatchCode, tabWorkspace, workspaceHeader } from './tabWorkspace';
import type { PrivateChatInfo } from './privateChat';
import type { Actor, Event, Mode, ModelRoute, Policy, Proposal, Run, Source } from '@pin/core';
export type { Actor, Event, ModelRoute, Policy, Proposal, Run, Source };
export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  mode?: Mode;
}
export interface Budget {
  spentUsd?: number;
  reservedUsd?: number;
  limitUsd?: number;
  dispatchCeilingUsd?: number;
  [key: string]: unknown;
}
export interface ModelRouteSummary {
  route: string;
  modelId: string;
  label?: string;
  location: string;
  trust: string;
  provenanceKind: string;
  provenance: string;
  dataLocation: string;
  version: number;
  maxOutputTokens?: number;
}
export interface Profile {
  inkExport?: boolean;
  actor: Actor;
  policy: Policy;
  presets: string[];
  models: ModelRoute[];
  modelRoutes: ModelRouteSummary[];
  defaultModels?: { chat?: string; documents?: string; apps?: string };
  budget: Budget;
  desktop: boolean;
  session?: SessionInfo | null;
  privateChat?: PrivateChatInfo;
}
export interface SessionInfo {
  expiresAt: string;
  idleTimeoutMinutes: number;
  transport?: 'bearer' | 'cookie';
}
/** Why the server ended a human session: inactivity or its absolute lifetime. */
export type SessionEnd = 'idle' | 'expired' | undefined;
/** Server verdict on resuming an interrupted run; `tools` gives the replay class of each tool it started. */
export interface ResumeCheck {
  resumable: boolean;
  reason: string;
  tools: Record<string, 'safe' | 'unsafe'>;
}
export interface RunDetail {
  run: Run;
  sources: Source[];
  proposals: Proposal[];
  events: Event[];
  resume?: ResumeCheck;
}
export const nativeAvailable = '__TAURI_INTERNALS__' in window;
export class PinApi {
  private desktopConnection?: Promise<unknown>;
  private readonly client: PinClient;
  private readonly pending = new Map<string, string>();
  /**
   * `token` is a bearer session (Mac app, quick windows); empty in the browser, whose session is an HttpOnly cookie
   * script never sees. `sessionKey` names the session for per-session caches either way.
   */
  constructor(
    public token: string,
    public base: string,
    private readonly onUnauthorized?: (end: SessionEnd) => void,
    public readonly sessionKey = token,
  ) {
    this.client = new PinClient(base || window.location.origin, token || undefined, this.transport);
  }
  async connectNative() {
    this.desktopConnection ??= native('connect_service', {
      baseUrl: `${this.base || window.location.origin}/api/v1`,
      userToken: this.token,
    }).catch(error => {
      this.desktopConnection = undefined;
      throw error;
    });
    return this.desktopConnection;
  }
  async get<T>(path: string): Promise<T> {
    return this.request(path);
  }
  // The generated client takes no AbortSignal; this goes through the same transport, so a 401 still ends the session.
  async getAbortable<T>(path: string, signal: AbortSignal): Promise<T> {
    const url = `${this.base || window.location.origin}/api/v1${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const response = await this.transport(url, { headers, signal });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    return response.json() as Promise<T>;
  }
  /**
   * A signed record in reading form. The request carries the bearer token, so it is fetched and shown from a blob;
   * a plain link would arrive unauthenticated. The Mac app has no second window, so it saves the file instead and
   * reports where (a blocked pop-up in the browser downloads it).
   */
  async openRecord(path: string, name: string) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const url = `${this.base || window.location.origin}/api/v1${path}${path.includes('?') ? '&' : '?'}tz=${encodeURIComponent(zone)}`;
    const headers: Record<string, string> = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    const response = await this.transport(url, { headers });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const blob = await response.blob();
    if (nativeAvailable || name.endsWith('.ink')) return offerFiles([{ name, content: blob, type: blob.type }]);
    const link = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(link), 60_000);
    if (!window.open(link, '_blank')) return offerFiles([{ name, content: blob, type: blob.type }]);
  }
  async post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.request(path, 'POST', body);
  }
  async put<T>(path: string, body: unknown): Promise<T> {
    return this.request(path, 'PUT', body);
  }
  async delete<T>(path: string, body?: unknown): Promise<T> {
    return this.request(path, 'DELETE', body);
  }
  /** A write whose method is chosen by the caller, such as a confirmed administrator change. */
  async send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body: unknown): Promise<T> {
    return this.request(path, method, body);
  }
  /** Ends a private chat while the page goes away: keepalive lets the request outlive the window. */
  endPrivateChatOnUnload(conversationId: string) {
    const url = `${this.base || window.location.origin}/api/v1/private-chats/${encodeURIComponent(conversationId)}/end`;
    const headers: Record<string, string> = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    void this.transport(url, { method: 'POST', headers, keepalive: true }).catch(() => undefined);
  }
  streamRunEvents(runId: string, after: number, signal: AbortSignal) {
    return this.client.streamRunEvents(runId, { after, signal });
  }
  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const [pathname, search] = path.split('?');
    for (const [operation, route] of Object.entries(operationRoutes)) {
      if (route.method !== method) continue;
      const names: string[] = [];
      const pattern = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
        names.push(name);
        return '([^/]+)';
      });
      const match = new RegExp(`^${pattern}$`).exec(`/api/v1${pathname}`);
      if (!match) continue;
      return this.client.request(operation as OperationId, {
        path: Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1])])),
        query: Object.fromEntries(new URLSearchParams(search)),
        body,
      }) as Promise<T>;
    }
    throw new Error(`This operation is not in the pinned API schema: ${method} ${pathname}`);
  }
  private transport: typeof fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    // Resent with the same key only where the server de-duplicates (the same rule on both sides).
    const retriable = isIdempotentWrite(init?.method ?? 'GET', pathname);
    const key = `${init?.method}:${input}:${init?.body || ''}`;
    const headers = new Headers(init?.headers);
    if (retriable) {
      const id = this.pending.get(key) || crypto.randomUUID();
      this.pending.set(key, id);
      headers.set('Idempotency-Key', id);
    }
    // Every request may carry the cookie, so every request carries the CSRF header the server requires for writes.
    headers.set('X-Pin-CSRF', '1');
    const cookie = !this.token && !nativeAvailable;
    if (cookie) {
      headers.set('X-Pin-Session', 'cookie');
      bindToTab(headers, String(input), init?.method ?? 'GET');
    }
    if (isBackground()) headers.set('X-Pin-Background', '1');
    const credentials: RequestCredentials = this.token || nativeAvailable ? 'omit' : 'include';
    const response = await fetch(input, { ...init, headers, credentials });
    if (response.status < 500) this.pending.delete(key);
    if (cookie && response.status === 409 && (await errorCode(response)) === mismatchCode) tabWorkspace.markConflict();
    // Only a signed-in client passes the callback: a rejected sign-in has no session to end.
    if (response.status === 401 && this.onUnauthorized) this.onUnauthorized(await sessionEndOf(response));
    return response;
  };
}
/**
 * The cookie is shared by every tab, so the request names the workspace this tab shows; a write is refused here
 * while another tab has changed the shared session. Only same-origin requests carry the header: a cross-origin
 * one (the Vite dev server) would need the server's CORS list to allow it first.
 */
function bindToTab(headers: Headers, url: string, method: string) {
  const { origin, pathname } = new URL(url);
  tabWorkspace.guard(method.toUpperCase(), pathname);
  const workspace = tabWorkspace.header(pathname);
  if (workspace && origin === window.location.origin) headers.set(workspaceHeader, workspace);
}
async function errorCode(response: Response): Promise<unknown> {
  try {
    return (await response.clone().json())?.code;
  } catch {
    return undefined;
  }
}
async function sessionEndOf(response: Response): Promise<SessionEnd> {
  try {
    const body = await response.clone().json();
    return body?.sessionEnd === 'idle' || body?.sessionEnd === 'expired' ? body.sessionEnd : undefined;
  } catch {
    return undefined;
  }
}
export function message(error: unknown): string {
  return readableError(error);
}
export async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
export async function native<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!nativeAvailable)
    throw new Error('Open the Pin desktop app to use a local folder. You can upload synthetic documents here.');
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

export function textBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

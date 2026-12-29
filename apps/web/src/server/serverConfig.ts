import { useCallback, useEffect, useRef, useState } from 'react';
import { message, native, nativeAvailable } from '../api';

// The Pin server the Mac app talks to. Native owns it; this is only a view. Only the explicit `set_server`
// command changes it, and that signs the user out of the old server.
export interface ServerConfig {
  url: string | null;
  source: 'user' | 'managed' | 'default';
  locked: boolean;
  invalid: boolean;
  suggestion: string | null;
  workspaceHint: string | null;
}

export const changedEvent = 'pin://server-changed';
export const localServer = 'http://localhost:3000';

export const originOf = (apiBase: string) => apiBase.replace(/\/api\/v1$/, '');
export const hostOf = (apiBase: string) => new URL(apiBase).host;

// People type "pin.example.com"; native decides what is acceptable, this only supplies the scheme.
export function withScheme(input: string): string {
  const text = input.trim();
  if (!text || text.includes('://')) return text;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(text) ? `http://${text}` : `https://${text}`;
}

export function lockReason(config: ServerConfig): string {
  if (config.source === 'managed') return 'Managed by your organization';
  return 'Server changes are turned off by your organization';
}

/** The configured server in the Mac app; `undefined` while loading. Not for the web build, where the server is the page origin. */
export function useServerConfig(onChanged?: (config: ServerConfig) => void): ServerConfig | undefined {
  const [config, setConfig] = useState<ServerConfig>();
  const handler = useRef(onChanged);
  handler.current = onChanged;
  useEffect(() => {
    if (!nativeAvailable) return;
    let stopped = false;
    let stop = () => {};
    native<ServerConfig>('server_config').then(
      value => !stopped && setConfig(value),
      () => {},
    );
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<ServerConfig>(changedEvent, event => {
        setConfig(event.payload);
        handler.current?.(event.payload);
      });
      if (stopped) off();
      else stop = off;
    });
    return () => {
      stopped = true;
      stop();
    };
  }, []);
  return config;
}

export type Check = { state: 'idle' } | { state: 'checking' } | { state: 'error'; error: string };

/** Connecting = native validation, health check and save. Resolves true when the server was set. */
export function useConnect() {
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const connect = useCallback(async (input: string) => {
    setCheck({ state: 'checking' });
    try {
      await native('set_server', { url: withScheme(input) });
      setCheck({ state: 'idle' });
      return true;
    } catch (error) {
      setCheck({ state: 'error', error: message(error) });
      return false;
    }
  }, []);
  return { check, connect, reset: () => setCheck({ state: 'idle' }) };
}

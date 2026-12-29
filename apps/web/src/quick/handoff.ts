// Pure rules for the quick prompt: modes, shortcuts, and the typed hand-off to the main window.
// No DOM imports, so the node tests can load it. `Navigation` mirrors `Navigate` in src-tauri/src/navigate.rs.

export const quickModes = ['chat', 'documents', 'apps', 'agents'] as const;
export type QuickMode = (typeof quickModes)[number];
export const defaultQuickMode: QuickMode = 'chat';
export const quickModeLabels: Record<QuickMode, string> = {
  chat: 'Chat',
  documents: 'Documents',
  apps: 'Apps',
  agents: 'Agents',
};
export const quickModeKey = 'pin-quick-mode';
export const maxPrompt = 12_000;

export interface Navigation {
  section: QuickMode;
  conversationId?: string;
  prompt?: string;
}

export function isQuickMode(value: unknown): value is QuickMode {
  return typeof value === 'string' && (quickModes as readonly string[]).includes(value);
}

export function storedQuickMode(raw: string | null | undefined): QuickMode {
  return isQuickMode(raw) ? raw : defaultQuickMode;
}

export function nextMode(current: QuickMode, backwards = false): QuickMode {
  const step = backwards ? quickModes.length - 1 : 1;
  return quickModes[(quickModes.indexOf(current) + step) % quickModes.length];
}

interface KeyLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}
export type QuickKey =
  | { action: 'mode'; mode: QuickMode }
  | { action: 'cycle'; backwards: boolean }
  | { action: 'open' }
  | { action: 'close' };

// Tab / Shift+Tab cycle modes, ⌘1–⌘4 pick one, ⌘↩ opens in Pin, Escape closes. Enter/Shift+Enter belong to the field.
export function quickKey(event: KeyLike): QuickKey | undefined {
  if (event.key === 'Escape') return { action: 'close' };
  if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey)
    return { action: 'cycle', backwards: !!event.shiftKey };
  if (event.key === 'Enter' && event.metaKey) return { action: 'open' };
  const digit = Number(event.key);
  if (
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    Number.isInteger(digit) &&
    digit >= 1 &&
    digit <= quickModes.length
  )
    return { action: 'mode', mode: quickModes[digit - 1] };
  return undefined;
}

export function submitKey(event: KeyLike & { isComposing?: boolean }): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.isComposing;
}

export function cleanPrompt(text: string): string {
  return text.trim().slice(0, maxPrompt);
}

// Documents, Apps and Agents need context the panel cannot give, so they only carry the prompt across.
export function handoff(mode: QuickMode, text: string): Navigation {
  const prompt = cleanPrompt(text);
  return prompt ? { section: mode, prompt } : { section: mode };
}

export function openConversation(conversationId: string): Navigation {
  return { section: 'chat', conversationId };
}

// Anything arriving as an event is untrusted data until it passes this.
export function parseNavigation(value: unknown): Navigation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { section, conversationId, prompt } = value as Record<string, unknown>;
  if (!isQuickMode(section)) return undefined;
  const nav: Navigation = { section };
  if (typeof conversationId === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(conversationId))
    nav.conversationId = conversationId;
  if (typeof prompt === 'string' && prompt) nav.prompt = prompt.slice(0, maxPrompt);
  return nav;
}

// Rows of text the single-line field grows to before it scrolls.
export const maxFieldLines = 4;
export function fieldHeight(scrollHeight: number, lineHeight: number): number {
  return Math.min(Math.max(scrollHeight, lineHeight), lineHeight * maxFieldLines);
}

// Pure preference rules; storage lives in storage.ts so these stay loadable by the node tests.
type Mode = 'chat' | 'documents' | 'apps';

export const panes = [
  { id: 'general', label: 'General' },
  { id: 'account', label: 'Account' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'models', label: 'Models' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'about', label: 'About' },
] as const;
export type PaneId = (typeof panes)[number]['id'];

export const choiceSections: { mode: Mode; label: string }[] = [
  { mode: 'chat', label: 'Chat' },
  { mode: 'documents', label: 'Documents' },
  { mode: 'apps', label: 'Apps' },
];

export function boolFromStorage(raw: string | null | undefined, fallback: boolean): boolean {
  return raw === 'on' ? true : raw === 'off' ? false : fallback;
}

type Choices = Partial<Record<Mode, string>>;

// An empty route means "workspace default", so the key is dropped rather than stored blank.
export function withChoice(choices: Choices, mode: Mode, route: string): Choices {
  const next = { ...choices };
  if (route) next[mode] = route;
  else delete next[mode];
  return next;
}
export const resetChoices = (): Choices => ({});
export const hasChoices = (choices: Choices) => Object.values(choices).some(Boolean);

// Per-viewer preferences. localStorage conveniences only: nothing here is authority, and storage may be unavailable.
import { modelChoiceKey } from '../modelChoice';
import { quickModeKey, storedQuickMode, type QuickMode } from '../quick/handoff';
import { boolFromStorage } from './preferences';

export const keepInMenuBarKey = 'pin-keep-in-menu-bar';
export { modelChoiceKey };

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage is optional. */
  }
}

export const readKeepInMenuBar = () => boolFromStorage(read(keepInMenuBarKey), true);
export const saveKeepInMenuBar = (on: boolean) => write(keepInMenuBarKey, on ? 'on' : 'off');
export const readQuickMode = (): QuickMode => storedQuickMode(read(quickModeKey));
export const saveQuickMode = (mode: QuickMode) => write(quickModeKey, mode);

// The storage event only reaches other windows; announce a change to this one too.
export function announce(key: string) {
  try {
    window.dispatchEvent(new StorageEvent('storage', { key }));
  } catch {
    /* Nothing is listening in this environment. */
  }
}

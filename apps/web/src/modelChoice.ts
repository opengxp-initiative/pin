import type { Mode } from '@pin/core';

export const modelChoiceKey = 'pin-model-choice';

// The explicit per-section model choice ('' means the workspace default). A per-viewer convenience only.
export function loadChoices(): Partial<Record<Mode, string>> {
  try {
    const value = JSON.parse(localStorage.getItem(modelChoiceKey) || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export function saveChoices(choices: Partial<Record<Mode, string>>) {
  try {
    localStorage.setItem(modelChoiceKey, JSON.stringify(choices));
  } catch {
    /* Storage is optional. */
  }
}

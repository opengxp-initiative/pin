import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopPlatform, quickShortcutLabel, thisComputer } from '../apps/web/src/platform.ts';

const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const windows =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Edg/140.0';

// @req FR-26
test('the desktop platform drives the shortcut label and the computer name', () => {
  assert.equal(desktopPlatform(mac), 'mac');
  assert.equal(desktopPlatform(windows), 'windows');
  assert.equal(desktopPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'other');
  assert.equal(quickShortcutLabel('mac'), '⌥Space');
  assert.equal(
    quickShortcutLabel('windows'),
    'Ctrl+Shift+Space',
    'matches QUICK_ACCELERATOR in src-tauri/src/shell.rs',
  );
  assert.deepEqual([thisComputer('mac'), thisComputer('windows')], ['This Mac', 'This PC']);
});

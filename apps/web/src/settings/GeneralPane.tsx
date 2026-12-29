import { useState } from 'react';
import { native as nativeCall } from '../api';
import { quickModeLabels, quickModes, isQuickMode } from '../quick/handoff';
import { desktopPlatform, quickShortcutLabel } from '../platform';
import { Check, Field, Form } from './Form';
import { readKeepInMenuBar, readQuickMode, saveKeepInMenuBar, saveQuickMode } from './storage';
import { SoundSettings } from './SoundSettings';

export function GeneralPane({ native }: { native: boolean }) {
  return (
    <Form>
      <SoundSettings />
      {native && <MacOptions />}
    </Form>
  );
}

function MacOptions() {
  const [mode, setMode] = useState(readQuickMode);
  const [keep, setKeep] = useState(readKeepInMenuBar);
  function chooseMode(value: string) {
    if (!isQuickMode(value)) return;
    saveQuickMode(value);
    setMode(value);
  }
  function chooseKeep(on: boolean) {
    saveKeepInMenuBar(on);
    setKeep(on);
    void nativeCall('set_keep_in_menu_bar', { enabled: on }).catch(() => {});
  }
  return (
    <>
      <Field label="Default mode">
        <select aria-label="Default quick prompt mode" value={mode} onChange={event => chooseMode(event.target.value)}>
          {quickModes.map(id => (
            <option key={id} value={id}>
              {quickModeLabels[id]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Shortcut" help="The shortcut cannot be changed yet.">
        <kbd className="settings-key">{quickShortcutLabel(desktopPlatform(navigator.userAgent))}</kbd>
      </Field>
      <Field label="Menu bar">
        <Check checked={keep} onChange={chooseKeep}>
          Keep Pin in the menu bar when the window is closed
        </Check>
      </Field>
    </>
  );
}

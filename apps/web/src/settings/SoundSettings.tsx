import { useEffect, useState } from 'react';
import { interfaceSounds, soundPreferenceKey } from '../sounds';
import { Check, Field } from './Form';

export function SoundSettings() {
  const [enabled, setEnabled] = useState(interfaceSounds.enabled);
  const [preview, setPreview] = useState('');
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === soundPreferenceKey || event.key === null) {
        interfaceSounds.refreshPreference();
        setEnabled(interfaceSounds.enabled);
      }
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  function toggle(enabled: boolean) {
    interfaceSounds.setEnabled(enabled);
    setEnabled(enabled);
    setPreview('');
    if (enabled) interfaceSounds.play('navigate');
  }

  return (
    <Field label="Sounds" help="Cues for navigation and finished responses.">
      <Check checked={enabled} onChange={toggle}>
        Subtle interface sounds
      </Check>
      <div className="settings-inline">
        <button
          type="button"
          className="secondary"
          disabled={!enabled}
          onClick={() =>
            setPreview(
              interfaceSounds.play('complete') ? 'Sound preview played.' : 'Sound preview unavailable right now.',
            )
          }
        >
          Preview Sound
        </button>
        {preview && (
          <span className="settings-help" role="status">
            {preview}
          </span>
        )}
      </div>
    </Field>
  );
}

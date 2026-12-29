import { useEffect, useState } from 'react';
import { native as nativeCall } from '../api';
import { Field, Form } from './Form';

const licenses = [
  { file: 'foley-MIT.txt', label: 'Foley (interface sounds), MIT' },
  { file: 'archivo-OFL.txt', label: 'Archivo, SIL OFL' },
  { file: 'source-serif-4-OFL.txt', label: 'Source Serif 4, SIL OFL' },
  { file: 'ibm-plex-mono-OFL.txt', label: 'IBM Plex Mono, SIL OFL' },
];

interface Facts {
  version: string;
  signing: string;
}

export function AboutPane({ native, serviceUrl }: { native: boolean; serviceUrl: string }) {
  const [facts, setFacts] = useState<Facts>();
  useEffect(() => {
    if (native) nativeCall<Facts>('about_info').then(setFacts, () => {});
  }, [native]);
  return (
    <Form>
      <Field label="Pin">{native ? `Version ${facts?.version ?? '…'}` : 'Web app'}</Field>
      <Field label="Service">
        <span className="settings-url">{serviceUrl}</span>
      </Field>
      {native && <Field label="Signing">{facts?.signing ?? '…'}</Field>}
      <Field label="Licenses" help="Pin is Apache-2.0. Bundled assets keep their own licenses.">
        {licenses.map(item => (
          <License key={item.file} {...item} />
        ))}
      </Field>
    </Form>
  );
}

function License({ file, label }: { file: string; label: string }) {
  const [text, setText] = useState('');
  async function load(event: React.SyntheticEvent<HTMLDetailsElement>) {
    if (!event.currentTarget.open || text) return;
    try {
      setText(await (await fetch(`/licenses/${file}`)).text());
    } catch {
      setText('The license text could not be loaded.');
    }
  }
  return (
    <details onToggle={event => void load(event)}>
      <summary>{label}</summary>
      <pre className="settings-license">{text || 'Loading…'}</pre>
    </details>
  );
}

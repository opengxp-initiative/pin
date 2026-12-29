import { useEffect, useRef } from 'react';
import { nativeAvailable } from './api';

interface Outcome {
  saved?: boolean;
  name?: string;
  folder?: string;
  error?: string;
}

/**
 * Mac app: a download the page started without `offerFiles` (a plain link) goes through native's save panel;
 * native reports the outcome as `pin://download` and this shows it, so no download ends silently.
 */
export function useNativeDownloads(notice: (text: string) => void, error: (text: string) => void) {
  const report = useRef({ notice, error });
  report.current = { notice, error };
  useEffect(() => {
    if (!nativeAvailable) return;
    let stopped = false;
    let stop = () => {};
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<Outcome>('pin://download', event => show(event.payload, report.current));
      if (stopped) off();
      else stop = off;
    });
    return () => {
      stopped = true;
      stop();
    };
  }, []);
}

function show(outcome: Outcome, report: { notice: (text: string) => void; error: (text: string) => void }) {
  const name = outcome.name || 'The file';
  if (outcome.saved) return report.notice(`Saved ${name}${outcome.folder ? ` in ${outcome.folder}` : ''}.`);
  if (outcome.error) return report.error(`${name} was not saved. ${outcome.error} Try again.`);
  report.notice(`${name} was not saved (cancelled).`);
}

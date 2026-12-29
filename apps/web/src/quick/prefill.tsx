import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Navigation, QuickMode } from './handoff';

// A prompt handed over from the quick panel waits here until the view that owns the field mounts and takes it.
interface Prefill {
  section: QuickMode;
  prompt: string;
}
interface PrefillValue {
  pending?: Prefill;
  take: () => void;
}
const PrefillContext = createContext<PrefillValue>({ take: () => {} });

interface Targets {
  goTo: (section: QuickMode) => void;
  openConversation: (id: string) => void;
  done: () => void;
}

// Applies one hand-off: go to the section, open the conversation if given, and park the prompt.
export function usePrefillProvider(nav: Navigation | undefined, targets: Targets) {
  const [pending, setPending] = useState<Prefill>();
  useEffect(() => {
    if (!nav) return;
    targets.goTo(nav.section);
    if (nav.conversationId) targets.openConversation(nav.conversationId);
    setPending(nav.prompt ? { section: nav.section, prompt: nav.prompt } : undefined);
    targets.done();
  }, [nav]);
  return pending;
}

export function PrefillScope({ pending, children }: { pending?: Prefill; children: ReactNode }) {
  const [taken, setTaken] = useState<Prefill>();
  const value = pending && pending !== taken ? { pending, take: () => setTaken(pending) } : { take: () => {} };
  return <PrefillContext.Provider value={value}>{children}</PrefillContext.Provider>;
}

// One call in the view that owns the field: `usePrefill('documents', setQuestion)`.
export function usePrefill(section: QuickMode, apply: (prompt: string) => void) {
  const { pending, take } = useContext(PrefillContext);
  useEffect(() => {
    if (pending?.section !== section) return;
    apply(pending.prompt);
    take();
  }, [pending]);
}

// Shown while a hand-off still has no field to land in (Agents before one is chosen).
export function PrefillNote({ section, text }: { section: QuickMode; text: string }) {
  const { pending } = useContext(PrefillContext);
  if (pending?.section !== section) return null;
  return (
    <p className="notice" role="status">
      {text} <q>{pending.prompt.length > 80 ? `${pending.prompt.slice(0, 80)}…` : pending.prompt}</q>
    </p>
  );
}

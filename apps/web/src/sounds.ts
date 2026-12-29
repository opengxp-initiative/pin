import { isActiveRun } from '@pin/core';
import { play, set, unlock } from '@foleyjs/core';

export const soundPreferenceKey = 'pin-interface-sounds';
type SoundCue = 'navigate' | 'send' | 'complete' | 'attention';
const cues = {
  navigate: { name: 'tap', volume: 0.5, pitch: -5 },
  send: { name: 'bubble', volume: 0.8, pitch: -7 },
  complete: { name: 'ready', volume: 0.75, pitch: -3 },
  attention: { name: 'denied', volume: 0.65, pitch: 0 },
} as const;
const browserEnvironment = {
  storage: () => localStorage,
  active: () => typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus(),
  available: () => typeof window !== 'undefined' && ('AudioContext' in window || 'webkitAudioContext' in window),
  now: () => performance.now(),
};

export class InterfaceSounds {
  private lastPlayed = -Infinity;
  private current?: ReturnType<typeof play>;
  private readonly pendingRuns = new Set<string>();
  private enabledForSession: boolean;

  constructor(
    private readonly engine = { play, set, unlock },
    private readonly environment = browserEnvironment,
  ) {
    this.enabledForSession = this.readPreference();
  }

  get enabled() {
    return this.enabledForSession;
  }

  setEnabled(enabled: boolean) {
    try {
      this.environment.storage().setItem(soundPreferenceKey, enabled ? 'on' : 'off');
    } catch {
      /* Storage restrictions must not interrupt work. */
    }
    this.enabledForSession = enabled;
    try {
      this.engine.set({ muted: !enabled });
    } catch {
      /* Audio is optional. */
    }
    if (!enabled) this.stop();
  }

  refreshPreference() {
    this.setEnabled(this.readPreference());
  }

  prime() {
    if (!this.canPlay()) return;
    try {
      this.configure();
      this.engine.unlock();
    } catch {
      /* Unsupported or blocked audio stays silent. */
    }
  }

  play(cue: SoundCue) {
    if (!this.canPlay() || this.environment.now() - this.lastPlayed < 180) return false;
    try {
      this.configure();
      this.stop();
      const { name, ...options } = cues[cue];
      this.current = this.engine.play(name, options);
      if (!this.current) return false;
      this.lastPlayed = this.environment.now();
      return true;
    } catch {
      return false;
    }
  }

  trackRun(id: string) {
    this.pendingRuns.add(id);
  }

  observeRun(id: string, status: string) {
    if (!this.pendingRuns.has(id) || isActiveRun({ status })) return;
    // Consume completion while hidden or muted, rather than replaying it later.
    this.pendingRuns.delete(id);
    if (status === 'completed') this.play('complete');
    else if (['failed', 'interrupted'].includes(status)) this.play('attention');
  }

  reset() {
    this.pendingRuns.clear();
    this.stop();
  }

  private canPlay() {
    return this.enabled && this.environment.active() && this.environment.available();
  }

  private readPreference() {
    try {
      return this.environment.storage().getItem(soundPreferenceKey) !== 'off';
    } catch {
      return this.enabledForSession ?? true;
    }
  }

  private configure() {
    this.engine.set({ volume: 0.35, theme: 'soft', space: 0, muted: false, hover: false });
  }

  private stop() {
    try {
      this.current?.stop();
    } catch {
      /* Audio must never block a UI action. */
    }
    this.current = undefined;
  }
}

export const interfaceSounds = new InterfaceSounds();

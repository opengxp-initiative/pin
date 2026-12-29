import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CueName, set } from '@foleyjs/core';
import { InterfaceSounds, soundPreferenceKey } from '../apps/web/src/sounds.ts';

function setup() {
  const values = new Map<string, string>();
  const played: CueName[] = [],
    settings: Parameters<typeof set>[0][] = [];
  const state = { active: true, available: true, now: 1000, stopped: 0, unlocked: 0 };
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  } as Storage;
  const engine = {
    play: (name: CueName) => {
      played.push(name);
      return {
        stop: () => {
          state.stopped++;
        },
      };
    },
    set: (value: Parameters<typeof set>[0]) => {
      settings.push(value);
    },
    unlock: () => {
      state.unlocked++;
    },
  };
  const environment = {
    storage: () => storage,
    active: () => state.active,
    available: () => state.available,
    now: () => state.now,
  };
  return { sounds: new InterfaceSounds(engine, environment), engine, environment, storage, played, settings, state };
}

// @req FR-26
test('mute survives reload and silences an existing cue, even when storage is unavailable', () => {
  const { sounds, engine, environment, storage, played, state } = setup();
  sounds.play('complete');
  sounds.setEnabled(false);
  assert.equal(state.stopped, 1);
  assert.equal(storage.getItem(soundPreferenceKey), 'off');
  assert.equal(new InterfaceSounds(engine, environment).enabled, false);
  state.now += 1000;
  sounds.prime();
  sounds.play('navigate');
  assert.equal(state.unlocked, 0);
  assert.equal(played.length, 1);
  const restricted = new InterfaceSounds(engine, {
    ...environment,
    storage: () => {
      throw new Error('Storage disabled');
    },
  });
  restricted.setEnabled(false);
  assert.equal(restricted.enabled, false);
  assert.equal(restricted.play('complete'), false);
});

// @req FR-26
test('historical runs and repeated polls stay silent; only a tracked terminal result cues once', () => {
  const { sounds, played } = setup();
  sounds.observeRun('historical', 'completed');
  sounds.trackRun('requested');
  sounds.observeRun('requested', 'queued');
  sounds.observeRun('requested', 'running');
  assert.deepEqual(played, []);
  sounds.observeRun('requested', 'completed');
  sounds.observeRun('requested', 'completed');
  assert.deepEqual(played, ['ready']);
});

// @req FR-26
test('hidden completions are consumed without later replay, and cancellation stays silent', () => {
  const { sounds, played, state } = setup();
  state.active = false;
  sounds.prime();
  sounds.trackRun('background');
  sounds.observeRun('background', 'completed');
  state.active = true;
  sounds.observeRun('background', 'completed');
  sounds.trackRun('cancelled');
  sounds.observeRun('cancelled', 'cancelled');
  sounds.trackRun('reset');
  sounds.reset();
  sounds.observeRun('reset', 'completed');
  assert.deepEqual(played, []);
  assert.equal(state.unlocked, 0);
});

// @req FR-26
test('rapid interactions are bounded and a changed preference in another window mutes playback', () => {
  const { sounds, played, settings, storage, state } = setup();
  assert.equal(sounds.play('navigate'), true);
  assert.equal(sounds.play('send'), false);
  state.now += 200;
  assert.equal(sounds.play('send'), true);
  assert.deepEqual(played, ['tap', 'bubble']);
  assert.equal(settings[0].volume, 0.35);
  assert.equal(settings[0].space, 0);
  storage.setItem(soundPreferenceKey, 'off');
  sounds.refreshPreference();
  state.now += 1000;
  assert.equal(sounds.enabled, false);
  assert.equal(sounds.play('complete'), false);
});

// @req FR-26
test('unavailable or failed audio cannot interrupt the operation calling it', () => {
  const { sounds, engine, environment, state } = setup();
  state.available = false;
  sounds.prime();
  assert.equal(sounds.play('attention'), false);
  state.available = true;
  const broken = new InterfaceSounds(
    {
      ...engine,
      play: () => {
        throw new Error('Audio unavailable');
      },
      unlock: () => {
        throw new Error('Audio blocked');
      },
    },
    environment,
  );
  assert.doesNotThrow(() => broken.prime());
  assert.equal(broken.play('attention'), false);
});

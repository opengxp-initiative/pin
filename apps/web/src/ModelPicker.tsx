import type { Mode } from '@pin/core';
import { Field } from './layout';
import { chatRoute, defaultRoute, describeRoute, modelLabel, routeOptions } from './models';
import { privateModel } from './privateChat';
import type { WorkspaceState } from './useWorkspace';

export function ModelPicker({ state, section }: { state: WorkspaceState; section: Mode }) {
  const { profile } = state;
  const run = state.detail?.run;
  const pinned = section !== 'chat' && run?.mode === section ? run.model : undefined;
  const isPrivate = section === 'chat' && state.privateChat.on;
  const choice = state.chosenModel(section);
  const value = isPrivate ? (privateModel(profile?.privateChat, choice) ?? '') : choice;
  const fallback = section === 'chat' ? chatRoute(profile, '', isPrivate) : defaultRoute(profile, section);
  const options = routeOptions(profile).filter(
    option => !isPrivate || profile?.privateChat?.routes.includes(option.route),
  );
  return (
    <Field label="Model" hint={pinned ? 'Pinned to this run' : undefined}>
      <select
        value={pinned ?? value}
        disabled={!!pinned || !options.length}
        onChange={event => state.setChoice(section, event.target.value)}
      >
        {pinned ? (
          <option value={pinned}>{modelLabel(pinned, profile?.modelRoutes)}</option>
        ) : (
          <>
            <option value="">{fallback ? `Auto · ${describeRoute(fallback)}` : 'No approved model available'}</option>
            {options.map(option => (
              <option key={option.route} value={option.route}>
                {describeRoute(option)}
              </option>
            ))}
          </>
        )}
      </select>
    </Field>
  );
}

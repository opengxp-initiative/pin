import { useEffect, useState } from 'react';
import type { PinApi, Policy } from '../../api';
import { modelLabel, presetLabel } from '../../models';
import type { ModelEntry } from '../../ModelRegistry';
import { PrivateChatPolicy } from '../../PrivateChatPolicy';
import { destinationLabel, toolLabel } from '../labels';
import type { PageProps } from '../pages';
import { PolicyPage } from './PolicyPage';
import { toggled } from './policyFields';

const toolIds = ['documents.read', 'documents.analyze', 'documents.write', 'apps.lookup', 'apps.browser', 'apps.write'];
const destinationIds = ['fixture', 'granted-folder'];
const presetIds = ['general', 'completeness', 'application'];
const defaultSlots = [
  ['chat', 'Chat'],
  ['documents', 'Documents'],
  ['apps', 'Applications'],
] as const;

export function ModelAccessPage(props: PageProps) {
  const approved = useApprovedRoutes(props.api, props.state.profile);
  const routesOf = (draft: Policy) => Array.from(new Set([...approved, ...draft.models]));
  return (
    <PolicyPage
      {...props}
      name="model access"
      heading="Who may use which models"
      fields={['localOnly', 'models', 'presets', 'defaultModels']}
      missing={draft =>
        draft.models.length && draft.presets.length ? undefined : 'Choose at least one model and one assistant preset.'
      }
    >
      {(draft, change) => (
        <>
          <label className="checkbox-line">
            <input type="checkbox" checked={draft.localOnly} onChange={e => change({ localOnly: e.target.checked })} />
            Keep all work on company models
          </label>
          <p className="caption">
            Hosted models are refused while this is on. If the company model is unavailable, the work fails clearly
            instead of moving to a hosted model.
          </p>
          <fieldset>
            <legend>Models people may use</legend>
            <p className="caption">
              Only approved models can be switched on.{' '}
              <button type="button" className="text-button" onClick={() => props.openPage('models')}>
                Approve models in Model registry
              </button>
            </p>
            <div className="option-list">
              {routesOf(draft).map(route => (
                <label key={route}>
                  <input
                    type="checkbox"
                    checked={draft.models.includes(route)}
                    onChange={() => change(withModels(draft, toggled(draft.models, route)))}
                  />
                  <span>{modelLabel(route, props.state.profile?.modelRoutes)}</span>
                  <span className="option-note">{approved.includes(route) ? '' : 'Not approved'}</span>
                </label>
              ))}
              {!routesOf(draft).length && <p className="caption">No approved models yet. Approve one first.</p>}
            </div>
          </fieldset>
          <fieldset>
            <legend>Assistant presets</legend>
            <div className="option-list">
              {presetIds.map(preset => (
                <label key={preset}>
                  <input
                    type="checkbox"
                    checked={draft.presets.includes(preset)}
                    onChange={() => change({ presets: toggled(draft.presets, preset) })}
                  />
                  <span>{presetLabel(preset)}</span>
                  <span className="option-id">{preset}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {Object.keys(draft.defaultModels ?? {}).length > 0 && <DefaultModels draft={draft} change={change} />}
        </>
      )}
    </PolicyPage>
  );
}

export function ToolsPage(props: PageProps) {
  return (
    <PolicyPage
      {...props}
      name="tools and destinations"
      heading="What assistants may do"
      fields={['tools', 'destinations']}
    >
      {(draft, change) => (
        <>
          <p className="caption">
            When you need this: to let assistants read or write documents, or look things up in applications, beyond
            answering questions.
          </p>
          <fieldset>
            <legend>Allowed actions</legend>
            <div className="option-list">
              {Array.from(new Set([...toolIds, ...draft.tools])).map(tool => (
                <label key={tool}>
                  <input
                    type="checkbox"
                    checked={draft.tools.includes(tool)}
                    onChange={() => change({ tools: toggled(draft.tools, tool) })}
                  />
                  <span>{toolLabel(tool)}</span>
                  <span className="option-id">{tool}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Where changes may be sent</legend>
            <div className="option-list">
              {destinationIds.map(destination => (
                <label key={destination}>
                  <input
                    type="checkbox"
                    checked={draft.destinations.includes(destination)}
                    onChange={() => change({ destinations: toggled(draft.destinations, destination) })}
                  />
                  <span>{destinationLabel(destination)}</span>
                  <span className="option-id">{destination}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <p className="callout">
            Every proposed change is still reviewed exactly and approved by a person, and the server checks authority
            each time. This list only sets what can be proposed.
          </p>
        </>
      )}
    </PolicyPage>
  );
}

export function PrivateChatPage(props: PageProps) {
  return (
    <PolicyPage
      {...props}
      name="private chat"
      heading="Chats that are never kept"
      fields={['privateChat']}
      missing={draft => {
        const minutes = draft.privateChat?.maxIdleMinutes ?? 60;
        return minutes >= 5 && minutes <= 240 && Number.isInteger(minutes)
          ? undefined
          : 'Enter a whole number of idle minutes from 5 to 240.';
      }}
    >
      {(draft, change) => <PrivateChatPolicy policy={draft} onChange={change} />}
    </PolicyPage>
  );
}

function DefaultModels({ draft, change }: { draft: Policy; change: (own: Partial<Policy>) => void }) {
  return (
    <fieldset>
      <legend>Default model by kind of work</legend>
      <div className="default-models">
        {defaultSlots.map(([slot, label]) => (
          <label key={slot}>
            {label}
            <select
              value={draft.defaultModels?.[slot] ?? ''}
              onChange={e => {
                const { [slot]: _removed, ...rest } = draft.defaultModels ?? {};
                change({ defaultModels: e.target.value ? { ...rest, [slot]: e.target.value } : rest });
              }}
            >
              <option value="">Automatic</option>
              {draft.models.map(route => (
                <option key={route} value={route}>
                  {route}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// A default must stay one of the listed models, so switching a model off clears any default that used it.
function withModels(draft: Policy, models: string[]): Partial<Policy> {
  const kept = Object.entries(draft.defaultModels ?? {}).filter(([, route]) => models.includes(route as string));
  return { models, ...(draft.defaultModels && { defaultModels: Object.fromEntries(kept) }) };
}

function useApprovedRoutes(api: PinApi, profile: unknown) {
  const [routes, setRoutes] = useState<string[]>([]);
  useEffect(() => {
    void api
      .get<ModelEntry[]>('/models/registry')
      .then(entries => setRoutes(entries.filter(entry => entry.current).map(entry => entry.route)))
      .catch(() => undefined);
  }, [api, profile]);
  return routes;
}

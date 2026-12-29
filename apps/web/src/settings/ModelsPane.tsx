import { useState } from 'react';
import type { Profile } from '../api';
import { loadChoices, saveChoices } from '../modelChoice';
import { defaultRoute, describeRoute, routeOptions } from '../models';
import { Field, Form } from './Form';
import { choiceSections, hasChoices, resetChoices, withChoice } from './preferences';
import { announce, modelChoiceKey } from './storage';

// Approved routes are the workspace's, and read-only here. The per-section choice is a viewer convenience;
// the server still decides which route may run.
export function ModelsPane({ profile }: { profile?: Profile }) {
  const [choices, setChoices] = useState(loadChoices);
  const options = routeOptions(profile);
  function change(next: typeof choices) {
    setChoices(next);
    saveChoices(next);
    announce(modelChoiceKey);
  }
  if (!profile) return <p className="caption">Loading approved models…</p>;
  return (
    <Form>
      <Field
        label="Approved routes"
        help={options.length === 0 ? 'No model routes are approved for this workspace.' : undefined}
      >
        <ul className="settings-routes">
          {options.map(option => (
            <li key={option.route}>
              <span>{option.label}</span>
              <span className={`settings-mark ${option.location}`}>{option.mark}</span>
            </li>
          ))}
        </ul>
      </Field>
      {choiceSections.map(({ mode, label }) => {
        const fallback = defaultRoute(profile, mode);
        return (
          <Field label={label} key={mode}>
            <select
              aria-label={`Model for ${label}`}
              value={choices[mode] ?? ''}
              onChange={event => change(withChoice(choices, mode, event.target.value))}
            >
              <option value="">Auto{fallback ? ` (${describeRoute(fallback)})` : ''}</option>
              {options.map(option => (
                <option key={option.route} value={option.route}>
                  {describeRoute(option)}
                </option>
              ))}
            </select>
          </Field>
        );
      })}
      <Field help="Your choice applies to new work in that section. The server decides which route may run.">
        <button className="secondary" disabled={!hasChoices(choices)} onClick={() => change(resetChoices())}>
          Reset to Auto
        </button>
      </Field>
    </Form>
  );
}

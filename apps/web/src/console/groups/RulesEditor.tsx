import { useEffect, useState } from 'react';
import { message, type ModelRouteSummary, type PinApi, type Policy } from '../../api';
import type { AdminChange } from '../../adminChange';
import { modelLabel, presetLabel } from '../../models';
import { toolLabel } from '../labels';
import '../policy/policy.css';
import { hasRules, rulesChange, rulesLines, type GroupRules } from './rules';

type Field = 'models' | 'tools' | 'presets';
type Choice = Record<Field, string[]>;

interface Props {
  api: PinApi;
  group: { id: string; name: string; policy: GroupRules | null };
  routes?: ModelRouteSummary[];
  /** Why the viewer may not change the rules; undefined when they may. The server decides. */
  why?: string;
  busy: boolean;
  onError: (text: string) => void;
  onSave: (change: AdminChange) => void;
}

/** Model and tool rules of one group. A list left fully ticked sets no limit; rules only narrow the workspace policy. */
export function RulesEditor({ api, group, routes, why, busy, onError, onSave }: Props) {
  const [workspace, setWorkspace] = useState<Policy>();
  const [choice, setChoice] = useState<Choice>();
  const [local, setLocal] = useState(false);
  useEffect(() => {
    api.get<Policy>('/policy').then(setWorkspace, error => onError(message(error)));
  }, [api]);
  useEffect(() => {
    if (!workspace) return;
    const rules = group.policy ?? {};
    setChoice({
      models: rules.models ?? workspace.models,
      tools: rules.tools ?? workspace.tools,
      presets: rules.presets ?? workspace.presets,
    });
    setLocal(rules.localOnly === true);
  }, [workspace, group.policy]);

  if (!workspace || !choice) return <div className="skeleton" role="status" aria-label="Loading rules" />;
  const toggle = (field: Field, id: string) =>
    setChoice({
      ...choice,
      [field]: choice[field].includes(id) ? choice[field].filter(x => x !== id) : [...choice[field], id],
    });
  const next = draftRules(choice, workspace, local);
  const changed = JSON.stringify(next) !== JSON.stringify(group.policy ?? {});
  const lines = rulesLines(group.policy, routes);

  return (
    <fieldset className="group-rules" disabled={Boolean(why)}>
      <legend>Model and tool rules</legend>
      <p className="caption">{lines.length ? lines.join(' · ') : 'No rules: members follow the workspace policy.'}</p>
      <div className="grant-columns">
        <Choices
          title="Models"
          ids={workspace.models}
          chosen={choice.models}
          label={id => modelLabel(id, routes)}
          onToggle={id => toggle('models', id)}
        />
        <Choices
          title="Tools"
          ids={workspace.tools}
          chosen={choice.tools}
          label={toolLabel}
          onToggle={id => toggle('tools', id)}
        />
        <Choices
          title="Presets"
          ids={workspace.presets}
          chosen={choice.presets}
          label={presetLabel}
          onToggle={id => toggle('presets', id)}
        />
      </div>
      <label className="grant-option">
        <input type="checkbox" checked={local} onChange={() => setLocal(!local)} />
        <span>
          Company models only
          <small>Their work never goes to a hosted model.</small>
        </span>
      </label>
      <p className="caption">
        Rules only narrow the workspace policy. A person in several rule groups gets what at least one of them allows.
      </p>
      {why && <p className="caption">{why}</p>}
      <div className="detail-row">
        <button
          type="button"
          className="primary"
          disabled={busy || Boolean(why) || !changed || !hasRules(next)}
          onClick={() => onSave(rulesChange(group.id, group.name, next))}
        >
          Save rules…
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || Boolean(why) || !hasRules(group.policy)}
          onClick={() => onSave(rulesChange(group.id, group.name, null))}
        >
          No rules (members follow the workspace policy)…
        </button>
      </div>
    </fieldset>
  );
}

interface ChoicesProps {
  title: string;
  ids: string[];
  chosen: string[];
  label: (id: string) => string;
  onToggle: (id: string) => void;
}

function Choices({ title, ids, chosen, label, onToggle }: ChoicesProps) {
  return (
    <div className="grant-column">
      <span className="grant-heading">{title}</span>
      {ids.map(id => (
        <label key={id} className="grant-option">
          <input type="checkbox" checked={chosen.includes(id)} onChange={() => onToggle(id)} />
          <span>
            {label(id)}
            {label(id) !== id && <small>{id}</small>}
          </span>
        </label>
      ))}
    </div>
  );
}

/** Only the lists that differ from the workspace's become rules. */
function draftRules(choice: Choice, workspace: Policy, local: boolean): GroupRules {
  const rules: GroupRules = {};
  for (const field of ['models', 'tools', 'presets'] as const) {
    const all = workspace[field];
    if (!all.every(id => choice[field].includes(id))) rules[field] = all.filter(id => choice[field].includes(id));
  }
  if (local) rules.localOnly = true;
  return rules;
}

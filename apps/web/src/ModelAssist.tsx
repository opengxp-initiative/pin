import { useState } from 'react';
import type { WorkspaceState } from './useWorkspace';
import { Markdown, type Citation } from './Markdown';
import { UnfinishedRun } from './UnfinishedRun';
import { modelLabel, routeOption } from './models';
import { usePrefill } from './quick/prefill';
import { MaskedMarker, PrivacyNotice } from './privacy/PrivacyNotice';
import { routeLocation, sendControl, useClientRules, useScreening } from './privacy/useScreening';
import type { PinApi } from './api';

export function ModelAssist({
  api,
  state,
  onCite,
}: {
  api: PinApi;
  state: WorkspaceState;
  onCite: (citation: Citation) => void;
}) {
  const [question, setQuestion] = useState('Summarize these synthetic documents with source references.');
  usePrefill('documents', setQuestion);
  const rules = useClientRules(api);
  const run = state.detail?.run;
  const screening = useScreening(rules, question, {
    profile: 'controlled',
    location: routeLocation(state.profile, run?.model),
  });
  const control = sendControl(screening, 'Ask');
  if (!run) return null;
  const hosted = routeOption(run.model, state.profile?.modelRoutes).location === 'hosted';
  return (
    <section className="section">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Optional model assistance</span>
          <h3>Ask an approved model</h3>
        </div>
      </div>
      <p className="caption">
        This explicitly sends permitted source excerpts through the run’s approved model route.
        {hosted && ' This uses a paid hosted model.'}
      </p>
      <label>
        Question
        <textarea rows={2} value={question} onChange={e => setQuestion(e.target.value)} />
      </label>
      <div className="privacy-slot">
        <PrivacyNotice screening={screening} text={question} />
      </div>
      <button
        className="secondary"
        disabled={state.busy || !question.trim() || control.disabled}
        title={control.disabled ? screening.blockReason : undefined}
        onClick={() => void state.infer(question)}
      >
        {control.label} · {modelLabel(run.model, state.profile?.modelRoutes)}
      </button>
      {run.privacy?.masked && <MaskedMarker masked />}
      {run.output && (
        <div className="response draft-response">
          <Markdown onCite={onCite}>{run.output}</Markdown>
        </div>
      )}
      {!run.output && (
        <UnfinishedRun
          run={run}
          check={state.detail?.resume}
          busy={state.busy}
          onResume={() => void state.resume(run.id)}
        />
      )}
    </section>
  );
}

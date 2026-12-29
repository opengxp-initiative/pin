import { isActiveRun } from '@pin/core';
import { useEffect, useState } from 'react';
import type { Run } from './api';
import { Icon, RunStatus } from './ui';

/**
 * The quiet line under an answer: copy and inspect, then the model it came from. The status shows only when a run
 * did not simply complete, because completion is the expected case.
 */
export function MessageFooter({ run, model, onInspect }: { run: Run; model: string; onInspect?: () => void }) {
  const text = run.output || run.partialOutput || '';
  const done = !isActiveRun(run);
  return (
    <div className="message-footer">
      {done && text && <CopyButton text={text} />}
      {done && onInspect && (
        <button type="button" className="message-action" title="Inspect in Trail & evidence" onClick={onInspect}>
          <Icon name="inspect" size={15} />
          <span className="visually-hidden">Inspect in Trail &amp; evidence</span>
        </button>
      )}
      <span className="message-model">{model}</span>
      {run.status !== 'completed' && <RunStatus run={run} />}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? 'Copied' : 'Copy answer';
  return (
    <button
      type="button"
      className="message-action"
      title={label}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
    >
      <Icon name={copied ? 'check' : 'copy'} size={15} />
      <span className="visually-hidden">{label}</span>
    </button>
  );
}

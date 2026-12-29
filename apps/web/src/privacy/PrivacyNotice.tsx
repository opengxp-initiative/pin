import { useEffect, useState } from 'react';
import { Icon } from '../ui';
import type { Screening } from './useScreening';
import './privacy.css';

interface Props {
  screening: Screening;
  text: string;
  /** A private route the user can switch to, when one is approved and the decision is block. */
  privateRoute?: { label: string; choose: () => void };
  /** The quick panel is too small for a details popover. */
  compact?: boolean;
  local?: boolean;
}

export function PrivacyStatus({ status, retry }: { status: string; retry?: () => void }) {
  return (
    <span className="caption" role="status">
      {status}{' '}
      {retry && (
        <button className="text-button" type="button" onClick={retry}>
          Retry
        </button>
      )}
    </span>
  );
}

const actionWord = { warn: 'Warning', mask: 'Will be masked', block: 'Blocked', allow: '' } as const;

// One line that takes the place of the composer caption, so appearing never moves anything.
export function PrivacyNotice({ screening, text, privateRoute, compact, local }: Props) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (screening.decision === 'allow') setOpen(false);
  }, [screening.decision]);
  if (screening.decision === 'allow') return null;
  const blocked = screening.decision === 'block';
  const message = blocked
    ? screening.blockReason
    : screening.decision === 'mask'
      ? local
        ? `Masked locally · ${screening.summary}`
        : `${screening.summary}. Will be masked before sending.`
      : `${screening.summary}.`;
  return (
    <div
      className="privacy-notice"
      data-decision={screening.decision}
      role="status"
      onKeyDown={e => e.key === 'Escape' && setOpen(false)}
    >
      <Icon name="lock" size={13} />
      <span className="privacy-message" title={message}>
        {message}
      </span>
      {privateRoute && blocked && (
        <button type="button" className="text-button" onClick={privateRoute.choose}>
          Switch to {privateRoute.label}
        </button>
      )}
      {!compact && (
        <button type="button" className="text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {open ? 'Hide' : local && screening.decision === 'mask' ? 'Preview' : 'Details'}
        </button>
      )}
      {open && <Details screening={screening} text={text} />}
    </div>
  );
}

function Details({ screening, text }: { screening: Screening; text: string }) {
  const result = screening.result!;
  const masking = screening.decision === 'mask';
  return (
    <div className="privacy-popover" role="dialog" aria-label="Screening details">
      {masking && (
        <>
          <span className="eyebrow">Sent as</span>
          <p className="privacy-preview">{result.masked}</p>
        </>
      )}
      <ul>
        {screening.findings.map((finding, index) => (
          <li key={`${finding.start}-${index}`}>
            <span className="privacy-chip" data-decision={finding.action}>
              {actionWord[finding.action]}
            </span>
            <span>{finding.label}</span>
            {screening.decision !== 'block' && finding.kind !== 'secret' && !finding.unevaluated && (
              <code>{text.slice(finding.start, finding.end)}</code>
            )}
            {masking && <span className="privacy-arrow">{result.placeholders[index]}</span>}
          </li>
        ))}
      </ul>
      <p className="caption">
        Patterns and glossary terms can miss sensitive details. Check the message before sending.
      </p>
    </div>
  );
}

/** Small chip for run records whose text was masked before dispatch. */
export function MaskedMarker({ masked }: { masked?: boolean }) {
  if (!masked) return null;
  return (
    <span className="privacy-marker" title="Personal data and confidential terms were replaced by placeholders">
      <Icon name="lock" size={11} /> Masked before sending
    </span>
  );
}

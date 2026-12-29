import { stillAuthorised, type DisconnectStep } from './disconnect';

interface Props {
  step: DisconnectStep;
  onRetry: () => void;
  onRemoveHere: () => void;
}

/** What went wrong while disconnecting this Mac, and the two ways on. Shared by the sign-out panel and Settings. */
export function DisconnectProblem({ step, onRetry, onRemoveHere }: Props) {
  if (step.kind === 'serverFailed')
    return (
      <div className="callout" role="alert">
        <p>
          <strong>This Mac is still authorised on the server.</strong> Pin could not revoke it: {step.reason}
        </p>
        <p>{stillAuthorised}</p>
        <div className="button-row">
          <button type="button" className="secondary" onClick={onRetry}>
            Try Again
          </button>
          <button type="button" className="text-button" onClick={onRemoveHere}>
            Remove from This Mac Only
          </button>
        </div>
      </div>
    );
  if (step.kind === 'localFailed')
    return (
      <div className="error" role="alert">
        <p>Pin could not remove the pairing stored on this Mac: {step.reason}</p>
        <button type="button" className="secondary" onClick={onRemoveHere}>
          Try Again
        </button>
      </div>
    );
  return null;
}

import { Icon } from './ui';

// The dark brand panel beside the sign-in and connect forms. Its top is the Mac window's drag area.
export function LoginIntro() {
  return (
    <div className="login-intro" data-tauri-drag-region>
      <div className="wordmark">
        <img className="brand-lockup" src="/identity/pin-logo-dark.svg" alt="Pin" />
        <span className="brand-endorse">An OpenGxP project</span>
      </div>
      <div>
        <span className="eyebrow">A workspace you can trust</span>
        <h1>
          Good work.
          <br />
          Grounded in evidence.
        </h1>
        <p>
          Bring conversations, documents and applications together. Keep the sources, decisions and outcomes in view.
        </p>
      </div>
      <span className="intro-foot">
        <Icon name="admin" /> Approved tools. Clear review. Retained records.
      </span>
    </div>
  );
}

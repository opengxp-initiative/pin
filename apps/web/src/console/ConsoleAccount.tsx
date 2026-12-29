import { useEffect, useRef, useState } from 'react';

interface Props {
  name?: string;
  workspace?: string;
  onSignOut: () => void;
}

// The signed-in person at the right of the top bar. The browser tab can sign out; the Mac window has no menu.
export function ConsoleAccount({ name, workspace, onSignOut }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <div className="console-account" ref={root}>
      <button
        className="console-account-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account, ${name ?? 'signed in'}`}
        onClick={() => setOpen(!open)}
      >
        <span className="console-avatar" aria-hidden="true">
          {(name ?? '?').trim().charAt(0).toUpperCase()}
        </span>
      </button>
      {open && (
        <div className="console-account-menu" role="menu">
          <div className="console-account-card">
            <strong>{name}</strong>
            <span>{workspace}</span>
          </div>
          <button role="menuitem" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

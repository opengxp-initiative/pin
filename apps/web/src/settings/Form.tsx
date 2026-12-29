import { useId, type ReactNode } from 'react';

// macOS settings form: right-aligned labels, left-aligned controls, help below in secondary style.
export function Form({ children }: { children: ReactNode }) {
  return <div className="settings-form">{children}</div>;
}

export function Field({ label, help, children }: { label?: string; help?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <>
      <div className="settings-label" id={id}>
        {label}
      </div>
      <div className="settings-control" role="group" aria-labelledby={label ? id : undefined}>
        {children}
        {help && <p className="settings-help">{help}</p>}
      </div>
    </>
  );
}

export function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="settings-check">
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

import type { ReactNode } from 'react';

// Layout primitives shared by every section. Styles live in layout.css.

// One scroll container per section. Inactive sections stay mounted but inert, so state and scroll survive switching.
export function Page({ active, fill, children }: { active: boolean; fill?: boolean; children: ReactNode }) {
  return (
    <div className={`page ${fill ? 'fill' : ''}`} inert={!active}>
      <div className="page-body">{children}</div>
    </div>
  );
}

export function PageHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {subtitle && <p>{subtitle}</p>}
    </header>
  );
}

// Intro line with the section's primary actions on the right.
export function PageLead({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-lead">
      <p>{children}</p>
      {actions}
    </div>
  );
}

export function Section({
  title,
  eyebrow,
  aside,
  children,
}: {
  title: ReactNode;
  eyebrow?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section">
      <div className="section-heading">
        <div>
          {eyebrow && <span className="eyebrow">{eyebrow}</span>}
          <h3>{title}</h3>
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

// Label above, control, hint below. The hint line is always reserved so neighbouring fields stay level.
export function Field({
  label,
  hint,
  wide,
  children,
}: {
  label: string;
  hint?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <label className={`field ${wide ? 'wide' : ''}`}>
      {label}
      {children}
      {hint !== undefined && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function ControlBar({ children }: { children: ReactNode }) {
  return <div className="control-bar">{children}</div>;
}

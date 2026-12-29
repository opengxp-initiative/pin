import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/** Open modals, innermost last. Only the innermost one answers Escape. */
const open: HTMLElement[] = [];

/** True while any modal is open, so window-wide shortcuts do not act on the page behind it. */
export const modalOpen = () => open.length > 0;

interface BackdropProps {
  className: string;
  /** Closes the dialog on Escape and on a click beside it. Leave it out where that must not dismiss it. */
  onDismiss?: () => void;
  children: ReactNode;
}

/**
 * Every modal sheet and confirmation renders through this: a backdrop portalled to `<body>`, with the rest of the
 * page made `inert`, so Tab, clicks and Enter cannot reach controls behind an approval or a signature.
 */
export function ModalBackdrop({ className, onDismiss, children }: BackdropProps) {
  const backdrop = useRef<HTMLDivElement>(null);
  useModal(backdrop, onDismiss);
  return createPortal(
    <div
      ref={backdrop}
      className={className}
      onMouseDown={event => event.target === event.currentTarget && onDismiss?.()}
    >
      {children}
    </div>,
    document.body,
  );
}

/**
 * Makes `ref` modal while mounted: everything outside it is `inert`. Focus moves in on open and returns to the
 * opener on close. `onEscape` runs on Escape for the innermost modal only.
 */
function useModal(ref: RefObject<HTMLElement | null>, onEscape?: () => void) {
  // Read during render: autoFocus inside the dialog moves focus before any effect runs.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const inerted = inertOutside(root);
    open.push(root);
    if (!root.contains(document.activeElement)) focusFirst(root);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || open[open.length - 1] !== root) return;
      // Handlers of the page behind (menus, search) must not see it either.
      event.stopPropagation();
      event.preventDefault();
      escape.current?.();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      open.splice(open.indexOf(root), 1);
      for (const element of inerted) element.inert = false;
      if (opener?.isConnected) opener.focus();
    };
  }, []);
}

/**
 * Sets `inert` on every sibling of `root` and of its ancestors up to `<body>`; returns what it changed, so closing
 * undoes only that. Portalled to `<body>`, the siblings are the app root and other portals, never an element whose
 * `inert` React manages (inactive pages).
 */
function inertOutside(root: HTMLElement) {
  const changed: HTMLElement[] = [];
  for (let node: HTMLElement = root; node.parentElement && node !== document.body; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.inert) continue;
      sibling.inert = true;
      changed.push(sibling);
    }
  }
  return changed;
}

const focusable =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusFirst(root: HTMLElement) {
  const target = root.querySelector<HTMLElement>('[autofocus]') ?? root.querySelector<HTMLElement>(focusable);
  if (target) return target.focus();
  if (!root.hasAttribute('tabindex')) root.tabIndex = -1;
  root.focus();
}

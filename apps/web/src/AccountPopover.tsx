import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Icon } from './ui';

export interface MenuEntry {
  label: string;
  run: () => void;
  /** A choice row (a workspace): shows a check mark in the leading lane when it is the current one. */
  checked?: boolean;
  /** Starts a new group: a hairline above and, when given, a small heading. */
  group?: string;
}

/** The browser's account menu: ARIA menu with arrow-key navigation; focus returns to the trigger on close. */
export function AccountPopover({ items, onClose }: { items: MenuEntry[]; onClose: (restoreFocus: boolean) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const rows = () => Array.from(list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
  useEffect(() => rows()[0]?.focus(), []);
  const choices = items.some(item => item.checked !== undefined);

  function onKeyDown(event: KeyboardEvent) {
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const go = (index: number) => {
      event.preventDefault();
      all[(index + all.length) % all.length]?.focus();
    };
    if (event.key === 'ArrowDown') go(at + 1);
    else if (event.key === 'ArrowUp') go(at - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(all.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      onClose(true);
    } else if (event.key === 'Tab') onClose(false);
  }
  return (
    <div className="account-menu" role="menu" aria-label="Account" ref={list} onKeyDown={onKeyDown}>
      {items.map((item, index) => (
        <div key={item.label} role="none" className="account-menu-row">
          {item.group !== undefined && index > 0 && <hr role="separator" />}
          {item.group && <span className="account-menu-heading">{item.group}</span>}
          <button
            role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={item.checked}
            tabIndex={-1}
            onClick={() => {
              onClose(false);
              if (!item.checked) item.run();
            }}
          >
            {choices && <span className="menu-check">{item.checked && <Icon name="check" size={14} />}</span>}
            {item.label}
          </button>
        </div>
      ))}
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { native, nativeAvailable, type Actor, type PinApi } from './api';
import { AccountPopover } from './AccountPopover';
import { popupAccountMenu } from './nativeAccountMenu';
import { SettingsSheet } from './settings/SettingsSheet';
import { SignOutPanel, type SignOutMode } from './SignOutPanel';
import type { Memberships } from './useMemberships';

// The account row is one list-row button. On the Mac it pops a native context menu; in the browser, a menu popover.
export function AccountMenu({
  api,
  actor,
  logout,
  trailing,
  memberships,
}: {
  api: PinApi;
  actor?: Actor;
  logout: () => void;
  trailing?: ReactNode;
  memberships?: Memberships;
}) {
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [panel, setPanel] = useState<SignOutMode>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const openSettings = () => (nativeAvailable ? void native('open_settings') : setSheet(true));
  // Outside the Mac app there is no paired device to explain, so signing out needs no panel.
  const signOut = () => (nativeAvailable ? setPanel('signOut') : logout());
  // With several workspaces the card is also the switcher: the current one is checked, another one switches.
  const workspaces = memberships && memberships.workspaces.length > 1 ? memberships.workspaces : [];
  const switchTo = (id: string) => void memberships?.switchTo(id);
  function press() {
    if (!nativeAvailable) return setOpen(value => !value);
    const rect = trigger.current!.getBoundingClientRect();
    const actions = { settings: openSettings, signOut, disconnect: () => setPanel('disconnect'), switchTo };
    void popupAccountMenu(actions, { x: rect.left + 8, y: rect.top }, workspaces).catch(() => setOpen(true));
  }
  function closeMenu(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }
  return (
    <div className="account" ref={root}>
      <button
        ref={trigger}
        aria-label={actor ? `Account menu for ${actor.name}` : 'Account menu'}
        className="account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={press}
      >
        <span className="avatar">{actor?.name.slice(0, 1) || '·'}</span>
        <span>
          <strong>{actor?.name || 'Connecting…'}</strong>
          {workspaces.length ? (
            <small className="account-workspace">{memberships?.current?.name ?? actor?.workspace}</small>
          ) : (
            <small>{actor?.role || 'Authenticated workspace'}</small>
          )}
        </span>
      </button>
      {trailing}
      {open && (
        <AccountPopover
          onClose={closeMenu}
          items={[
            ...workspaces.map((workspace, index) => ({
              label: workspace.name,
              checked: workspace.current,
              group: index === 0 ? 'Workspaces' : undefined,
              run: () => switchTo(workspace.id),
            })),
            { label: 'Settings…', run: openSettings, group: workspaces.length ? '' : undefined },
            { label: 'Sign Out…', run: signOut },
          ]}
        />
      )}
      {panel && (
        <SignOutPanel api={api} actorId={actor?.id} mode={panel} logout={logout} onClose={() => setPanel(undefined)} />
      )}
      {sheet && <SettingsSheet api={api} logout={logout} onClose={() => setSheet(false)} />}
    </div>
  );
}

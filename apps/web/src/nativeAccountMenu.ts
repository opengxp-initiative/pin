import type { Menu } from '@tauri-apps/api/menu';
import { desktopPlatform, thisComputer } from './platform';

export interface AccountActions {
  settings: () => void;
  signOut: () => void;
  disconnect: () => void;
  switchTo: (workspace: string) => void;
}
export interface MenuWorkspace {
  id: string;
  name: string;
  current: boolean;
}

// One native menu per workspace list; its items call whatever actions the latest click supplied.
let menu: Promise<Menu> | undefined;
let builtFor = '';
let actions: AccountActions | undefined;

/** Pops the macOS context menu for the account row at a window position (CSS pixels). */
export async function popupAccountMenu(
  next: AccountActions,
  at: { x: number; y: number },
  workspaces: MenuWorkspace[],
) {
  actions = next;
  const signature = JSON.stringify(workspaces);
  if (signature !== builtFor) menu = undefined;
  builtFor = signature;
  menu ??= build(workspaces).catch(error => {
    menu = undefined;
    throw error;
  });
  const { LogicalPosition } = await import('@tauri-apps/api/dpi');
  await (await menu).popup(new LogicalPosition(at.x, at.y));
}

async function build(workspaces: MenuWorkspace[]): Promise<Menu> {
  const { Menu, MenuItem, CheckMenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
  // Several workspaces: a disabled heading, one checked row per workspace, then the usual items.
  const switcher = workspaces.length
    ? [
        await MenuItem.new({ text: 'Workspaces', enabled: false }),
        ...(await Promise.all(
          workspaces.map(workspace =>
            CheckMenuItem.new({
              text: workspace.name,
              checked: workspace.current,
              action: () => (workspace.current ? undefined : actions?.switchTo(workspace.id)),
            }),
          ),
        )),
        await PredefinedMenuItem.new({ item: 'Separator' }),
      ]
    : [];
  const items = await Promise.all([
    MenuItem.new({ text: 'Settings…', accelerator: 'CmdOrCtrl+,', action: () => actions?.settings() }),
    PredefinedMenuItem.new({ item: 'Separator' }),
    MenuItem.new({ text: 'Sign Out…', action: () => actions?.signOut() }),
    MenuItem.new({
      text: `Disconnect ${thisComputer(desktopPlatform(navigator.userAgent))}…`,
      action: () => actions?.disconnect(),
    }),
  ]);
  return Menu.new({ items: [...switcher, ...items] });
}

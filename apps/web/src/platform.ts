// Desktop platform from the webview's user agent. Pure, so node tests can load it.
// WebKit on macOS reports "Macintosh"; WebView2 on Windows reports "Windows NT".
export type DesktopPlatform = 'mac' | 'windows' | 'other';

export function desktopPlatform(userAgent: string): DesktopPlatform {
  if (/Macintosh|Mac OS X/.test(userAgent)) return 'mac';
  if (/Windows NT/.test(userAgent)) return 'windows';
  return 'other';
}

/** The quick prompt shortcut registered natively (src-tauri quick_window). */
export function quickShortcutLabel(platform: DesktopPlatform) {
  return platform === 'mac' ? '⌥Space' : 'Ctrl+Shift+Space';
}

/** How the menu names this computer. */
export function thisComputer(platform: DesktopPlatform) {
  return platform === 'mac' ? 'This Mac' : 'This PC';
}

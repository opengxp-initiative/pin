import { native, nativeAvailable, type PinApi } from '../api';
import { consoleView } from './catalog';

// The Administration console is a browser page: its own tab on the web, the default browser from the Mac app.
const tabName = 'pin-admin-console';

/**
 * Opens the console, optionally at one page such as `usecases`. From the Mac app it opens in the browser with a
 * one-time code, so the person arrives signed in (session-handoff.ts); without one they sign in there.
 */
export function openAdminConsole(api: PinApi, page = '') {
  if (nativeAvailable) {
    void api
      .post<{ code: string }>('/auth/handoff')
      .then(
        ({ code }) => code,
        () => '',
      )
      .then(code => native('open_admin', { page, code }))
      .catch(() => {});
    return;
  }
  const url = `${window.location.pathname}?view=${consoleView}${page ? `#${page}` : ''}`;
  // A named target reuses the console tab instead of opening another one each time.
  window.open(url, tabName)?.focus();
}

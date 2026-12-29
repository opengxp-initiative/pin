// Mac-app screens that need the native bridge: first-run "Connect to Pin", the managed-and-locked sign-in line,
// Settings > Account with Change Server…, and the sheet. A stub stands in for Tauri's invoke, so this is the real
// web UI in headless Chromium with scripted native answers; nothing here touches the native code.
import type { Browser, BrowserContext, Page } from 'playwright-core';

type Native = Record<string, unknown>;
const unset = { url: null, source: 'default', locked: false, invalid: false, suggestion: null, workspaceHint: null };

// Installed before the app loads, as source text (a function body would be rewritten by the TypeScript loader).
// `answers` maps a command to its result; a string starting `error:` rejects.
const stub = (answers: Native) => `
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: () => 1,
    invoke: async command => {
      if (command === 'plugin:event|listen') return 1;
      const answer = ${JSON.stringify(answers)}[command];
      if (typeof answer === 'string' && answer.startsWith('error:')) throw answer.slice(6);
      return answer ?? null;
    },
  };
`;

async function open(browser: Browser, scheme: 'light' | 'dark', answers: Native) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
  await context.addInitScript({ content: stub(answers) });
  return context;
}

async function settingsWindow(context: BrowserContext, base: string): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 560, height: 520 });
  await page.goto(`${base}?view=settings`);
  await page.waitForSelector('.settings-tabs');
  return page;
}

export async function nativeScreens(browser: Browser, base: string, employee: string, out: string, failures: string[]) {
  const apiBase = `${base}api/v1`;
  const managed = { ...unset, url: apiBase, source: 'managed', locked: true };
  const chosen = { ...unset, url: apiBase, source: 'user' };
  for (const scheme of ['light', 'dark'] as const) {
    const first = await open(browser, scheme, {
      server_config: unset,
      set_server: 'error:That address did not answer like a Pin server.',
    });
    const onboarding = await first.newPage();
    await onboarding.goto(base);
    await onboarding.waitForSelector('.server-connect');
    await onboarding.screenshot({ path: `${out}/native-${scheme}-connect.png` });
    await onboarding.fill('.server-connect input', 'pin.example.com');
    await onboarding.click('.server-connect .primary');
    await onboarding.waitForSelector('.server-error');
    await onboarding.screenshot({ path: `${out}/native-${scheme}-connect-error.png` });
    if (!(await onboarding.locator('text=Use this Mac for local development').count()))
      failures.push(`native/${scheme}: local development shortcut missing`);
    await first.close();

    const lockedLogin = await open(browser, scheme, { server_config: managed });
    const login = await lockedLogin.newPage();
    await login.goto(base);
    await login.waitForSelector('.server-line');
    await login.screenshot({ path: `${out}/native-${scheme}-login-managed.png` });
    if (!(await login.locator('text=Managed by your organization').count()))
      failures.push(`native/${scheme}: managed note missing`);
    await lockedLogin.close();

    for (const [name, config] of [
      ['user', chosen],
      ['managed', managed],
    ] as const) {
      const context = await open(browser, scheme, {
        server_config: config,
        quick_session: { baseUrl: apiBase, token: employee },
        about_info: { version: '0.1.0', signing: 'ad hoc' },
      });
      const page = await settingsWindow(context, base);
      await page.click('#tab-account');
      await page.waitForSelector('.settings-url');
      await page.screenshot({ path: `${out}/native-${scheme}-settings-account-${name}.png` });
      const change = page.locator('button', { hasText: 'Change Server…' });
      if (name === 'managed' && (await change.count()))
        failures.push(`native/${scheme}: managed server offers Change Server…`);
      if (name === 'user') {
        await change.click();
        await page.waitForSelector('.server-sheet');
        await page.screenshot({ path: `${out}/native-${scheme}-change-server-sheet.png` });
      }
      await context.close();
    }
  }
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { Memberships } from './membership-support.ts';

// Browser tabs share one cookie session; each tab keeps its own workspace (apps/web/src/tabWorkspace.ts). This runs
// the built web client in Chromium. It needs the web build and PIN_BROWSER_EXECUTABLE, and is skipped without them.
let world: Memberships;
let browser: Browser | undefined;
let base = '';

before(async () => {
  world = await Memberships.start();
  const added = await world.addToBeta('admin', 'admin');
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const address = world.service.app.server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const executablePath = world.service.c.config.fixture.browserExecutablePath;
  if (executablePath && existsSync('apps/web/dist/index.html'))
    browser = await chromium.launch({ executablePath, headless: true });
});
after(async () => {
  await browser?.close();
  await world.close();
});

// @req INV-01 M2-4
test('a tab that missed the switch is refused, and its sheet names and offers the workspace the session is in', async t => {
  if (!browser) return t.skip('needs PIN_BROWSER_EXECUTABLE and the web build');
  const context = await browser.newContext();
  try {
    const home = await page(context);
    await signIn(home, 'admin');
    // A tab that never hears the others (no BroadcastChannel) learns of the switch only from the server.
    const deaf = await page(context, () => void ((window as any).BroadcastChannel = undefined));
    await bound(deaf);
    const switcher = await page(context);
    await bound(switcher);
    await switchTo(switcher, 'Beta workspace');

    const refused = deaf.waitForResponse(r => r.url().endsWith('/api/v1/runs') && r.request().method() === 'POST');
    await deaf.getByLabel('Message to assistant').fill('Synthetic message from a stale tab');
    await deaf.getByRole('button', { name: 'Send', exact: true }).click();
    assert.equal((await refused).status(), 409);
    assert.equal((await world.service.c.store.list('run', world.betaScope)).length, 0);

    const sheet = deaf.getByRole('alertdialog');
    await sheet.getByText('switched to Beta workspace').waitFor();
    const resume = sheet.getByRole('button', { name: 'Continue in Beta workspace' });
    await resume.waitFor();
    await resume.click();
    // The tab now works where the button said: bound to beta, and showing it.
    await boundTo(deaf, 'beta');
    await deaf.locator('.account-workspace', { hasText: 'Beta workspace' }).waitFor();
    // The tab that did hear the switch says the same.
    await home.getByRole('alertdialog').getByText('switched to Beta workspace').waitFor();
  } finally {
    await context.close();
  }
});

async function page(context: BrowserContext, init?: () => void) {
  const tab = await context.newPage();
  if (init) await tab.addInitScript(init);
  await tab.goto(base + '/');
  return tab;
}

async function signIn(tab: Page, username: string) {
  await tab.getByLabel('Username').fill(username);
  await tab.getByLabel('Password').fill(world.password);
  await tab.getByRole('button', { name: /Sign in/ }).click();
  await bound(tab);
}

/** Waits until the tab has bound itself to the session's workspace. */
function bound(tab: Page) {
  return tab.waitForFunction(() => !!sessionStorage.getItem('pin-tab-workspace'));
}

async function switchTo(tab: Page, workspace: string) {
  await tab.locator('.account-trigger').click();
  await tab.getByRole('menuitemradio', { name: workspace }).click();
  await tab.locator('.account-workspace', { hasText: workspace }).waitFor();
}

function boundTo(tab: Page, workspace: string) {
  return tab.waitForFunction(
    id => JSON.parse(sessionStorage.getItem('pin-tab-workspace') || 'null')?.workspace === id,
    workspace,
  );
}

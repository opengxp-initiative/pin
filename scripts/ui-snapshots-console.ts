// Headless check of the Administration console: the sidebar link in Pin opens it in its own tab, every page
// renders under its heading, search finds pages, and a narrow window keeps the navigation reachable.
//
//   node --import tsx scripts/ui-snapshots-console.ts
//
// Needs apps/web/dist built, the Postgres tunnel on 55432 and Playwright's Chromium (PIN_CHROMIUM overrides).
// Output goes to artifacts/ui-snapshots (ignored).
import { mkdirSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { TestService } from '../tests/harness.ts';
import { pages } from '../apps/web/src/console/catalog.ts';

const out = 'artifacts/ui-snapshots';

async function signIn(context: BrowserContext, url: string, service: TestService) {
  const response = await context.request.post(`${url}api/v1/auth/login`, {
    data: { username: 'admin', password: service.password },
    // The browser's own sign-in: ask for the HttpOnly session cookie, as the web app does.
    headers: { 'X-Pin-Session': 'cookie', 'X-Pin-CSRF': '1', Origin: url.replace(/\/$/, '') },
  });
  if (!response.ok()) throw new Error(`Sign-in failed: ${response.status()}`);
}

async function main() {
  mkdirSync(out, { recursive: true });
  const service = await TestService.start();
  const failures: string[] = [];
  try {
    const address = service.app.server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
    const browser = await chromium.launch({ executablePath: process.env.PIN_CHROMIUM });
    for (const scheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
      await signIn(context, url, service);
      const pin = await context.newPage();
      await pin.goto(url);
      await pin.waitForSelector('.records .console-link');
      await pin.screenshot({ path: `${out}/console-${scheme}-pin-sidebar.png` });
      const [tab] = await Promise.all([context.waitForEvent('page'), pin.locator('.console-link').click()]);
      await tab.waitForSelector('.console-page h1');
      await tab.evaluate(() => document.fonts.ready);
      for (const page of pages) {
        await tab.locator('.console-nav a', { hasText: page.label }).click();
        const heading = await tab.locator('.console-page h1').textContent();
        if (heading !== page.label) failures.push(`${scheme}: ${page.id} shows "${heading}"`);
        if (!tab.url().endsWith(`#${page.id}`)) failures.push(`${scheme}: ${page.id} not in the address`);
        await tab.waitForTimeout(400);
        await tab.screenshot({ path: `${out}/console-${scheme}-${page.id}.png` });
      }
      await tab.keyboard.press('/');
      await tab.keyboard.type('legal hold');
      const hits = await tab.locator('.console-search-results [role=option]').allTextContents();
      if (hits.length !== 1 || !hits[0].startsWith('Retention')) failures.push(`${scheme}: search hits ${hits}`);
      await tab.screenshot({ path: `${out}/console-${scheme}-search.png` });
      await tab.keyboard.press('Enter');
      if ((await tab.locator('.console-page h1').textContent()) !== 'Retention & legal holds')
        failures.push(`${scheme}: Enter did not open the search hit`);
      await tab.setViewportSize({ width: 390, height: 780 });
      await tab.waitForTimeout(600);
      await tab.screenshot({ path: `${out}/console-${scheme}-narrow.png` });
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (overflow) failures.push(`${scheme}: the narrow console scrolls sideways`);
      await context.close();
    }
    await checkHandoff(browser, url, service, failures);
    await browser.close();
  } finally {
    await service.close();
  }
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log(`The Administration console opens, shows every page and finds settings. Screenshots are in ${out}.`);
}

void main();

// The Mac app's link: a fresh browser with a one-time code lands in the console signed in, and the code leaves the URL.
async function checkHandoff(browser: Browser, url: string, service: TestService, failures: string[]) {
  const appToken = await service.login('admin');
  const { code } = (await service.request('POST', '/auth/handoff', appToken)).body;
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
  const tab = await context.newPage();
  await tab.goto(`${url}?view=admin&pin_handoff=${code}#people`);
  await tab.waitForSelector('.console-page h1', { timeout: 15000 }).catch(() => undefined);
  if ((await tab.locator('.console-page h1').textContent()) !== 'People')
    failures.push('handoff: console not signed in');
  if (tab.url().includes('pin_handoff')) failures.push('handoff: the code stayed in the address');
  await tab.screenshot({ path: `${out}/console-handoff.png` });
  await context.close();
}

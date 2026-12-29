// Composer screening states (warn, mask, block) in light and dark, on a hosted route, plus a no-layout-shift check.
import type { Browser } from 'playwright-core';
import type { TestService } from '../tests/harness.ts';

const rules = {
  policy: {
    matrix: { ordinary: { hosted: 'warn', private: 'warn' }, controlled: { hosted: 'mask', private: 'warn' } },
    strictPrivate: false,
  },
  kindActions: {},
  terms: [
    { term: 'Projekt Nachtigall', category: 'project', action: 'block' },
    { term: 'ZX-4410-Q', category: 'compound', action: 'mask' },
  ],
  patterns: [],
};

export async function seedPrivacy(service: TestService, admin: string) {
  await service.request('PUT', '/privacy/screening', admin, {
    rules,
    reason: 'Snapshot glossary',
    password: service.password,
  });
}

const states = [
  ['clean', 'Please summarise the synthetic checklist.'],
  ['warn', 'Mail the draft to anna.weber@example.org please.'],
  ['mask', 'Compare ZX-4410-Q with the reference, contact anna.weber@example.org.'],
  ['block', 'What is the status of Projekt Nachtigall?'],
] as const;

export async function privacyScreens(browser: Browser, url: string, token: string, out: string, failures: string[]) {
  for (const scheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
    await context.addInitScript(
      ([t]) => {
        sessionStorage.setItem('pin-token', t);
        localStorage.setItem('pin-model-choice', JSON.stringify({ chat: 'deepseek' }));
      },
      [token],
    );
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForSelector('.page-header');
    await page.locator('.segmented button', { hasText: 'Chat' }).click();
    const field = page.getByLabel('Message to assistant');
    await field.waitFor();
    let height: number | undefined;
    for (const [name, text] of states) {
      await field.fill(text);
      await page.waitForTimeout(150);
      const box = await page.locator('.composer').boundingBox();
      height ??= box?.height;
      if (box && height !== undefined && Math.abs(box.height - height) > 0.5)
        failures.push(`${scheme}: composer height changed in ${name} state (${height} -> ${box.height})`);
      await page.locator('.composer').screenshot({ path: `${out}/composer-${scheme}-${name}.png` });
    }
    await context.close();
  }
}

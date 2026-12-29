// Single sign-on screens for the headless snapshot check: the sign-in page with provider buttons, and a
// sensitive form where an SSO user sees "Confirm with …" instead of a password field. No provider is contacted:
// the buttons are drawn from the configuration and nothing is clicked through to a provider.
import type { Browser } from 'playwright-core';
import type { TestService } from '../tests/harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

const providers = [
  { id: 'microsoft', name: 'Microsoft', preset: 'entra', tenant: '11111111-1111-4111-8111-111111111111' },
  { id: 'google', name: 'Google', preset: 'google', hd: 'corp.example' },
  { id: 'okta', name: 'Okta', preset: 'oidc', issuer: 'https://idp.example.invalid' },
];

export async function ssoScreens(browser: Browser, url: string, service: TestService, out: string, failures: string[]) {
  const admin = await service.login('admin');
  for (const provider of providers) {
    const saved = await service.request('POST', '/identity/providers', admin, {
      clientId: 'pin-snapshot',
      credentialRef: 'snapshot',
      reason: 'Synthetic provider for the snapshot check',
      password: service.password,
      ...provider,
    });
    if (saved.status !== 200) failures.push(`sso: could not configure ${provider.id}: ${JSON.stringify(saved.body)}`);
  }
  const user = (await service.c.store.get('user', 'admin', demoScope))!;
  const linked = { ...user, identities: [{ providerId: 'microsoft', issuer: 'x', sub: 'snapshot', linkedAt: '' }] };
  await service.c.store.put('user', linked, demoScope);
  const session = await service.c.auth.startSession(linked, demoScope, {
    provider: 'microsoft',
    sub: 'snapshot',
    authTime: new Date().toISOString(),
  });
  for (const scheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForSelector('.sso-buttons');
    const labels = await page.locator('.sso-buttons button').allTextContents();
    for (const expected of ['Continue with Microsoft', 'Continue with Google', 'Continue with Okta'])
      if (!labels.includes(expected)) failures.push(`sso/${scheme}: missing button "${expected}" in ${labels}`);
    await page.screenshot({ path: `${out}/sso-${scheme}-login.png` });
    await context.close();

    const signedIn = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
    await signedIn.addInitScript(token => sessionStorage.setItem('pin-token', token), session.token);
    const review = await signedIn.newPage();
    // The Administration console is its own tab (?view=admin); its forms are what this check needs.
    await review.goto(`${url}?view=admin#people`);
    await review.waitForSelector('.console-page');
    // Administration's forms ask the signed-in SSO user to confirm with the provider, not for a password.
    await review
      .getByRole('button', { name: 'Confirm with Microsoft' })
      .first()
      .waitFor({ timeout: 5000 })
      .catch(() => {
        failures.push(`sso/${scheme}: "Confirm with Microsoft" not shown in Administration`);
      });
    if (await review.locator('input[type=password]').count())
      failures.push(`sso/${scheme}: password field shown to an SSO user`);
    await review.evaluate(() => document.fonts.ready);
    await review.screenshot({ path: `${out}/sso-${scheme}-confirm.png`, fullPage: true });
    await signedIn.close();
  }
}

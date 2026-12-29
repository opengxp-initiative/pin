// Headless UI check: screenshots every section at 1280x840 for employee, admin and reviewer, in light and dark,
// as web and as desktop (the `native` class), and asserts that the chrome and the page container do not move.
//
//   PIN_TEST_ENV_FILE=<deploy.env> node --import tsx scripts/ui-snapshots.ts
//
// Needs apps/web/dist built, the Postgres tunnel on 55432, and a Chromium: PIN_CHROMIUM overrides the path
// when Playwright's own download is unavailable. Output goes to artifacts/ui-snapshots (ignored).
import { mkdirSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';
import { TestService } from '../tests/harness.ts';
import { nativeScreens } from './ui-snapshots-native.ts';
import { privacyScreens, seedPrivacy } from './ui-snapshots-privacy.ts';
import { ssoScreens } from './ui-snapshots-sso.ts';

const out = 'artifacts/ui-snapshots';
const roles = ['employee', 'admin', 'reviewer'] as const;
const schemes = ['light', 'dark'] as const;
const shells = ['web', 'desktop'] as const;
const sectionLabels = ['Chat', 'Documents', 'Apps', 'Agents', 'Review', 'Trail & evidence'];

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function seed(service: TestService) {
  const admin = await service.login('admin');
  const employee = await service.login('employee');
  await service.enableTestModel(admin);
  const chat = await service.request('POST', '/runs', employee, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Summarise the synthetic training checklist for the new starters.',
  });
  const documents = await service.request('POST', '/runs', employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Review the completeness of the selected synthetic source documents.',
  });
  await service.request('POST', `/runs/${documents.body.id}/sources`, employee, {
    name: 'sop-training.md',
    text: 'Purpose: synthetic training procedure.\nScope: all starters.',
  });
  await seedPrivacy(service, admin);
  const reviewer = await service.login('reviewer');
  await seedAgents(service, { admin, employee, reviewer });
  return { admin, employee, reviewer };
}

// One approved agent with a run, one waiting draft and one sent back, so the Agents page and sidebar have content.
async function seedAgents(service: TestService, tokens: Record<'admin' | 'employee' | 'reviewer', string>) {
  const auth = { reason: 'Synthetic agent for the snapshot check', password: service.password };
  const content = (name: string) => ({
    name,
    description: `${name} works only with synthetic text`,
    instructions: 'Answer only with short synthetic summaries and cite nothing you were not given.',
    model: 'test',
    mode: 'chat',
    tools: [],
    memory: 'none',
    ...auth,
  });
  const decide = (id: string, decision: string) =>
    service.request('POST', `/agents/${id}/decision`, tokens.reviewer, {
      decision,
      expectedVersion: 1,
      reason: 'Checked the instructions and tools',
      password: service.password,
    });
  const approved = await service.request('POST', '/agents', tokens.admin, content('Meeting summariser'));
  await decide(approved.body.id, 'approve');
  await service.request('POST', `/agents/${approved.body.id}/runs`, tokens.employee, {
    input: 'Summarise the synthetic stand-up notes\nand list the open questions.',
  });
  await service.request('POST', '/agents', tokens.employee, content('Policy explainer'));
  const sentBack = await service.request('POST', '/agents', tokens.employee, content('Glossary helper'));
  await decide(sentBack.body.id, 'reject');
  await seedSchedules(service, tokens, approved.body.id);
}

// One active schedule and one waiting for approval, so the Schedules list and the decisions queue have content.
async function seedSchedules(service: TestService, tokens: Record<'employee' | 'reviewer', string>, agentId: string) {
  const body = (expression: string) => ({
    agentId,
    agentVersion: 1,
    input: 'Summarise the synthetic stand-up notes.',
    timing: { kind: 'cron', expression },
    timezone: 'Europe/Berlin',
    reason: 'Weekly synthetic summary',
    password: service.password,
  });
  const active = await service.request('POST', '/schedules', tokens.employee, body('0 8 * * 1-5'));
  await service.request('POST', `/schedules/${active.body.id}/decision`, tokens.reviewer, {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Timetable and cost are acceptable',
    password: service.password,
  });
  await service.request('POST', '/schedules', tokens.employee, body('0 17 * * 5'));
}

async function box(page: Page, selector: string): Promise<Box> {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`No box for ${selector}`);
  return found;
}

async function open(page: Page, label: string) {
  const tab = page.locator('.segmented button', { hasText: label });
  if (await tab.count()) await tab.click();
  else await page.locator('.records button', { hasText: label }).click();
  await page.waitForTimeout(350);
}

const centre = (b: Box) => b.y + b.height / 2;

// The toolbar's centre line is what the Mac traffic lights are also placed on (see tauri.conf.json).
async function checkToolbarAxis(page: Page, tag: string, failures: string[]) {
  const line = centre(await box(page, '.toolbar'));
  for (const selector of ['.brand-logo', '.segmented', '.toolbar-search input']) {
    const offset = Math.abs(centre(await box(page, selector)) - line);
    if (offset > 1) failures.push(`${tag}: ${selector} centre is ${offset.toFixed(1)}px off the toolbar centre line`);
  }
}

// The New agent sheet from the sidebar's New button; Escape closes it again.
async function checkSheet(page: Page, tag: string) {
  await open(page, 'Agents');
  await page.locator('.new-work').click();
  await page.waitForSelector('.agent-sheet');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/${tag}-agent-sheet.png` });
  await page.keyboard.press('Escape');
  await page.locator('.agent-cell .text-button', { hasText: 'Schedule' }).first().click();
  await page.waitForSelector('.agent-sheet');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/${tag}-schedule-sheet.png` });
  await page.keyboard.press('Escape');
  await page.locator('.schedule-row').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/${tag}-schedules.png`, fullPage: true });
}

const same = (a: Box, b: Box, keys: (keyof Box)[]) => keys.every(key => Math.abs(a[key] - b[key]) < 0.5);

async function main() {
  mkdirSync(out, { recursive: true });
  const service = await TestService.start();
  const failures: string[] = [];
  try {
    const tokens = await seed(service);
    const address = service.app.server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
    const browser = await chromium.launch({ executablePath: process.env.PIN_CHROMIUM });
    for (const shell of shells)
      for (const scheme of schemes)
        for (const role of roles) {
          const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: scheme });
          await context.addInitScript(token => sessionStorage.setItem('pin-token', token), tokens[role]);
          const page = await context.newPage();
          await page.goto(url);
          await page.waitForSelector('.page-header');
          if (shell === 'desktop') await page.evaluate(() => document.documentElement.classList.add('native'));
          await page.evaluate(() => document.fonts.ready);
          const baseline: Record<string, Box> = {};
          for (const label of sectionLabels) {
            if (!(await page.locator('.segmented button, .records button', { hasText: label }).count())) continue;
            await open(page, label);
            const tag = `${shell}-${scheme}-${role}-${label.replace(/\W+/g, '-').toLowerCase()}`;
            await page.screenshot({ path: `${out}/${tag}.png` });
            if (label === 'Chat') await checkToolbarAxis(page, `${shell}/${scheme}/${role}`, failures);
            const measured = {
              toolbar: await box(page, '.toolbar'),
              sidebar: await box(page, '.sidebar'),
              tabs: await box(page, '.segmented'),
              search: await box(page, '.toolbar-search'),
              body: await box(page, '.page:not([inert]) .page-body'),
              heading: await box(page, '.page:not([inert]) .page-header h1'),
              subtitle: await box(page, '.page:not([inert]) .page-header p'),
            };
            for (const [name, current] of Object.entries(measured)) {
              const keys: (keyof Box)[] = name === 'body' ? ['x', 'y', 'width'] : ['x', 'y', 'width', 'height'];
              const first = baseline[name];
              if (!first) baseline[name] = current;
              else if (!same(first, current, keys))
                failures.push(
                  `${shell}/${scheme}/${role}: ${name} moved on ${label}: ${JSON.stringify(first)} -> ${JSON.stringify(current)}`,
                );
            }
          }
          if (role === 'employee') await checkSheet(page, `${shell}-${scheme}-${role}`);
          await context.close();
        }
    await nativeScreens(browser, url, tokens.employee, out, failures);
    await privacyScreens(browser, url, tokens.employee, out, failures);
    await ssoScreens(browser, url, service, out, failures);
    await browser.close();
  } finally {
    await service.close();
  }
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log(`Chrome and page container are stable across sections. Screenshots are in ${out}.`);
}

void main();

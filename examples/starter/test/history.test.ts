/**
 * Record history in /admin, in a real browser (headless Chromium) against the
 * built starter with its demo record store (MOSTO_CMS_DEMO_RECORDS=1: fake
 * shop products in memory, with one earlier change by an AI assistant): edit
 * a product and see the entry with the values before and after, copy an
 * earlier value back with "Use this value" (unsaved until Save), the AI
 * badge, a bulk change grouped with the others, on a desktop and on a phone.
 *
 * Set MOSTO_CMS_HISTORY_SCREENSHOTS=<dir> to save screenshots.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EDITOR, startStarter, type StarterServer } from './server';

let srv: StarterServer;
let browser: Browser;
const shots = process.env.MOSTO_CMS_HISTORY_SCREENSHOTS;

async function shot(page: Page, name: string, target?: string): Promise<void> {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  if (target) {
    // The panel at the top of the screen, once the last toast has gone.
    await page.locator('.mc-toast').first().waitFor({ state: 'detached', timeout: 8_000 }).catch(() => {});
    await page.locator(target).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
  }
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function signIn(page: Page): Promise<void> {
  await page.goto(`${srv.base}/admin#forms`);
  await page.getByLabel('Email').fill(EDITOR.email);
  await page.getByLabel('Password', { exact: true }).fill(EDITOR.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('tab', { name: 'All content', selected: true }).waitFor();
}

async function openShop(page: Page): Promise<void> {
  await page.getByTestId('mc-nav-records-shop').click();
  await page.locator('.mc-records:not([hidden]) h1', { hasText: 'Shop products' }).waitFor();
  await page.locator('.mc-table tbody tr').first().waitFor();
}

const rows = (page: Page) => page.locator('.mc-records:not([hidden]) .mc-table tbody tr');
const row = (page: Page, name: string) => rows(page).filter({ has: page.locator('td', { hasText: new RegExp(`^${name}$`) }) });
const formTitle = (page: Page) => page.locator('.mc-record-form h1').textContent();
const entries = (page: Page) => page.getByTestId('mc-history-entry');
/** The changed fields of one entry as [field, before, after] (the phone layout prefixes the values with a label). */
const changes = (page: Page, i = 0) =>
  entries(page)
    .nth(i)
    .locator('tbody tr')
    .evaluateAll((trs) =>
      trs.map((tr) => [tr.querySelector('th'), tr.querySelector('.mc-rh-before'), tr.querySelector('.mc-rh-after')].map((c) => (c?.textContent ?? '').trim())),
    );

async function open(page: Page, name: string): Promise<void> {
  await row(page, name).getByRole('button', { name: `Open ${name}` }).click();
  await expect.poll(() => formTitle(page)).toBe(name);
  await page.getByTestId('mc-record-history').waitFor();
}

async function back(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Back to the list' }).first().click();
  await page.locator('.mc-records:not([hidden])').waitFor();
}

beforeAll(async () => {
  srv = await startStarter({ MOSTO_CMS_DEMO_RECORDS: '1' });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await srv?.stop();
});

for (const device of ['desktop', 'phone'] as const) {
  describe(`record history on a ${device}`, () => {
    let ctx: BrowserContext;
    let page: Page;
    const errors: string[] = [];
    // Each device edits its own product, so the two runs do not see each other's entries.
    const product = device === 'desktop' ? 'Carafe' : 'Chili oil';
    const bulk = device === 'desktop' ? ['Espresso cups', 'Linen tablecloth'] : ['Cotton napkins', 'Sea salt'];

    beforeAll(async () => {
      ctx = await browser.newContext(
        device === 'desktop'
          ? { viewport: { width: 1360, height: 860 }, locale: 'en-GB' }
          : { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB' },
      );
      page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page);
      await openShop(page);
    });
    afterAll(async () => ctx?.close());

    it('an edit shows up in the history with the values before and after', async () => {
      await open(page, product);
      await expect.poll(() => page.getByTestId('mc-record-history').textContent()).toContain('No changes recorded yet.');
      const before = await page.locator('[data-field="price"]').inputValue();
      await page.locator('[data-field="price"]').fill('31.5');
      await page.getByTestId('mc-record-save').click();
      await page.locator('.mc-toast', { hasText: 'Saved.' }).waitFor();
      await expect.poll(() => entries(page).count()).toBe(1);
      const e = entries(page).first();
      expect(await e.locator('.mc-rh-op').textContent()).toBe('Changed');
      expect(await e.locator('.mc-rh-who').textContent()).toBe(EDITOR.email);
      expect(await e.locator('time').textContent()).toBe('just now');
      // (On a phone the "Before:" / "After:" labels are CSS, not text.)
      expect(await changes(page)).toEqual([['Price (EUR)', before, '31.5']]);
      await shot(page, `${device}-1-entry`, '[data-testid=mc-record-history]');
    });

    it('"Use this value" puts the earlier value in the form as an unsaved change; Save writes it', async () => {
      await entries(page).first().getByTestId('mc-history-use').click();
      await page.locator('.mc-toast', { hasText: 'Price (EUR): the earlier value is in the form. Check it, then Save.' }).waitFor();
      await page.locator('.mc-dirty', { hasText: 'Unsaved changes' }).waitFor();
      const restored = await page.locator('[data-field="price"]').inputValue();
      expect(restored).not.toBe('31.5');
      // Focus moves to the field, so the person sees what changed.
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-field'))).toBe('price');
      await shot(page, `${device}-2-use-this-value`);
      expect(await entries(page).count()).toBe(1); // nothing written yet
      await page.getByTestId('mc-record-save').click();
      await page.locator('.mc-toast', { hasText: 'Saved.' }).last().waitFor();
      await expect.poll(() => entries(page).count()).toBe(2);
      const [[, b, a]] = await changes(page, 0);
      expect([b, a]).toEqual(['31.5', restored]);
      await back(page);
    });

    it('a change by the AI assistant carries a badge with the person it acted for', async () => {
      await open(page, 'Olive oil 500 ml');
      const e = entries(page).first();
      await expect.poll(() => e.getByTestId('mc-history-ai').textContent()).toBe('AI on behalf of anna@example.com');
      expect(await e.locator('.mc-rh-who').textContent()).toBe('Assistant');
      expect((await changes(page))[0]?.[0]).toBe('Description');
      await shot(page, `${device}-3-ai`, '[data-testid=mc-record-history]');
      await back(page);
    });

    it('a bulk change is grouped: "changed together with 1 other record"', async () => {
      for (const name of bulk) await row(page, name).locator('input.mc-check').check();
      await page.getByTestId('mc-bulk-offline').click();
      await page.getByRole('alertdialog').getByTestId('mc-dialog-confirm').click();
      await page.locator('.mc-toast', { hasText: '2 items changed.' }).waitFor();
      await open(page, bulk[1] as string);
      const e = entries(page).first();
      await expect.poll(() => e.getByTestId('mc-history-batch').textContent()).toBe('Changed together with 1 other record');
      expect((await changes(page))[0]?.[0]).toBe('Online');
      await shot(page, `${device}-4-bulk`, '[data-testid=mc-record-history]');
    });

    it('fits the screen: no sideways scrolling, touch-size buttons on a phone', async () => {
      const width = await page.evaluate(() => document.documentElement.clientWidth);
      const panel = await page.getByTestId('mc-record-history').boundingBox();
      expect(panel && panel.x >= 0 && panel.x + panel.width <= width + 1).toBe(true);
      const overflow = await page.getByTestId('mc-record-history').evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      if (device === 'phone') {
        const button = await entries(page).first().getByTestId('mc-history-use').boundingBox();
        expect(button?.height ?? 0).toBeGreaterThanOrEqual(40);
      }
      expect(errors).toEqual([]);
    });
  });
}

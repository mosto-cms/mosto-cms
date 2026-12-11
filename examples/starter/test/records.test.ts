/**
 * Record collections in /admin, in a real browser (headless Chromium) against
 * the built starter with its demo record store (MOSTO_CMS_DEMO_RECORDS=1: a
 * fake shop's products and categories in memory): list, search, filters,
 * sort, the online/offline toggle, create, edit, delete with confirmation,
 * on a desktop and on a phone, plus the admin mounted inside a host page
 * (`layout: 'embedded'`, /panel).
 *
 * Set MOSTO_CMS_RECORDS_SCREENSHOTS=<dir> to save screenshots.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EDITOR, startStarter, type StarterServer } from './server';

let srv: StarterServer;
let browser: Browser;
const shots = process.env.MOSTO_CMS_RECORDS_SCREENSHOTS;

async function shot(page: Page, name: string): Promise<void> {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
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
const names = (page: Page) => rows(page).evaluateAll((trs) => trs.map((tr) => (tr.querySelectorAll('td')[1]?.textContent ?? '').trim()));
const formTitle = (page: Page) => page.locator('.mc-record-form h1').textContent();

async function search(page: Page, text: string): Promise<void> {
  const before = await page.locator('.mc-records-count').textContent();
  await page.locator('.mc-search input').fill(text);
  // The list answers after the debounce.
  await expect.poll(() => page.locator('.mc-records-count').textContent(), { timeout: 5_000 }).not.toBe(before);
}

async function createProduct(page: Page, name: string): Promise<void> {
  await page.getByTestId('mc-record-new').click();
  await expect.poll(() => formTitle(page)).toBe('New item');
  // Create with the name missing: the field says why, nothing is sent.
  await page.locator('[data-field="price"]').fill('25');
  await page.getByTestId('mc-record-save').click();
  await page.locator('.mc-field-error', { hasText: 'This cannot be empty.' }).waitFor();
  await page.locator('[data-field="en.name"]').fill(name);
  await page.locator('[data-field="it.name"]').fill('Brocca in ceramica');
  await page.locator('[data-field="kind"]').selectOption('linen');
  await page.locator('[data-field="category"]').click();
  await page.getByRole('combobox', { name: 'Search in Shop categories' }).fill('tab');
  await page.getByRole('option', { name: 'Table' }).click();
  await page.locator('.mc-picker-value', { hasText: 'Table' }).waitFor();
  await page.getByTestId('mc-record-save').click();
  await page.locator('.mc-toast', { hasText: 'Created.' }).waitFor();
  await expect.poll(() => formTitle(page)).toBe(name);
}

async function deleteOpen(page: Page, name: string): Promise<void> {
  await page.getByTestId('mc-record-delete').click();
  const dialog = page.getByRole('alertdialog');
  await expect.poll(() => dialog.locator('h2').textContent()).toBe(`Delete “${name}”?`);
  await dialog.getByRole('button', { name: 'Yes, delete' }).click();
  await page.locator('.mc-toast', { hasText: 'Deleted.' }).waitFor();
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

describe('record collections on desktop', () => {
  let ctx: BrowserContext;
  let page: Page;
  const errors: string[] = [];

  beforeAll(async () => {
    ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, locale: 'en-GB' });
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
  });
  afterAll(async () => ctx?.close());

  it('lists the products with the schema columns, a count and the next page', async () => {
    await signIn(page);
    await openShop(page);
    await expect.poll(() => page.locator('.mc-records-count').textContent()).toBe('10 of 12');
    expect(await page.locator('.mc-records:not([hidden]) .mc-table th').allTextContents()).toEqual(['Photo', 'Name (EN)↑', 'Kind', 'Price (EUR)↕', 'In stock↕', 'Online']);
    expect((await names(page)).slice(0, 3)).toEqual(['Carafe', 'Chili oil', 'Cotton napkins']);
    await shot(page, 'desktop-1-list');
    await page.getByTestId('mc-load-more').click();
    await expect.poll(() => rows(page).count()).toBe(12);
  });

  it('searches, filters by kind and sorts by price', async () => {
    await search(page, 'oil');
    expect(await names(page)).toEqual(['Chili oil', 'Olive oil 500 ml']);
    await search(page, '');
    await page.locator('.mc-chip', { hasText: 'Food' }).click();
    await expect.poll(() => rows(page).count()).toBe(5);
    await page.getByRole('button', { name: 'Sort by Price (EUR)' }).click();
    await expect.poll(async () => (await names(page))[0]).toBe('Sea salt');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect.poll(() => rows(page).count()).toBe(10);
  });

  it('puts a product online from the list', async () => {
    await page.getByRole('switch', { name: 'Put “Water tumbler” online' }).click();
    await page.locator('.mc-toast', { hasText: '“Water tumbler” is online.' }).waitFor();
    await page.getByRole('switch', { name: 'Take “Water tumbler” offline' }).waitFor();
  });

  it('creates, edits and deletes a product', async () => {
    await createProduct(page, 'Ceramic jug');
    await shot(page, 'desktop-2-form');
    await page.locator('[data-field="price"]').fill('27.5');
    await page.locator('.mc-dirty', { hasText: 'Unsaved changes' }).waitFor();
    await page.getByTestId('mc-record-save').click();
    await page.locator('.mc-toast', { hasText: 'Saved.' }).waitFor();
    await page.getByRole('button', { name: 'Back to the list' }).click();
    await search(page, 'jug');
    expect(await names(page)).toEqual(['Ceramic jug']);
    expect(await rows(page).first().locator('td.mc-num').first().textContent()).toBe('27.5');
    await rows(page).first().getByRole('button', { name: 'Open Ceramic jug' }).click();
    await expect.poll(() => formTitle(page)).toBe('Ceramic jug');
    await deleteOpen(page, 'Ceramic jug');
    await expect.poll(() => page.locator('.mc-records-empty').textContent()).toContain('No results');
    expect(errors).toEqual([]);
  });

  it('mounts inside a host page (embedded layout): no fixed positioning, the host header stays visible', async () => {
    await page.goto(`${srv.base}/panel`);
    await page.locator('.mc-records:not([hidden]) h1', { hasText: 'Shop products' }).waitFor();
    const layout = await page.evaluate(() => {
      const root = document.querySelector('.mc-root') as HTMLElement;
      const slot = document.querySelector('[data-testid=panel-slot]') as HTMLElement;
      const r = root.getBoundingClientRect();
      const s = slot.getBoundingClientRect();
      return {
        position: getComputedStyle(root).position,
        zIndex: getComputedStyle(root).zIndex,
        toast: getComputedStyle(document.querySelector('.mc-toast-zone') as HTMLElement).position,
        inside: r.top >= s.top - 1 && r.left >= s.left - 1 && r.bottom <= s.bottom + 1 && r.right <= s.right + 1,
        overflow: document.documentElement.style.overflow,
        hash: location.hash,
      };
    });
    expect(layout).toEqual({ position: 'relative', zIndex: 'auto', toast: 'absolute', inside: true, overflow: '', hash: '' });
    await page.getByText('The host app’s own header').waitFor();
    await rows(page).first().getByRole('button', { name: /^Open / }).click();
    await page.locator('.mc-record-form h1').waitFor();
    await shot(page, 'desktop-3-embedded');
    expect(errors).toEqual([]);
  });
});

describe('record collections on a phone', () => {
  let ctx: BrowserContext;
  let page: Page;
  const errors: string[] = [];

  beforeAll(async () => {
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB' });
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
  });
  afterAll(async () => ctx?.close());

  it('shows the list as a table that scrolls sideways with the first columns pinned', async () => {
    await signIn(page);
    await openShop(page);
    const table = await page.evaluate(() => {
      const wrap = document.querySelector('.mc-records:not([hidden]) .mc-table-wrap') as HTMLElement;
      const ths = [...document.querySelectorAll('.mc-records:not([hidden]) .mc-table th')] as HTMLElement[];
      return {
        scrolls: wrap.scrollWidth > wrap.clientWidth,
        fitsScreen: wrap.getBoundingClientRect().right <= window.innerWidth + 1,
        sticky: ths.slice(0, 3).map((th) => getComputedStyle(th).position),
        minFont: Math.min(...[...document.querySelectorAll('.mc-records:not([hidden]) :is(th, td, .mc-chip, .mc-records-count, .mc-filter-label)')].map((e) => parseFloat(getComputedStyle(e).fontSize))),
      };
    });
    expect(table).toEqual({ scrolls: true, fitsScreen: true, sticky: ['sticky', 'sticky', 'static'], minFont: 14 });
    await shot(page, 'phone-1-list');
    await search(page, 'glass');
    expect(await names(page)).toEqual(['Red wine glass']);
    await search(page, '');
  });

  it('creates, edits and deletes a product in a one-column form', async () => {
    await createProduct(page, 'Ceramic jug');
    const oneColumn = await page.evaluate(() => {
      const fields = [...document.querySelectorAll('.mc-record-field')] as HTMLElement[];
      return fields.every((f) => f.getBoundingClientRect().right <= window.innerWidth + 1) && new Set(fields.map((f) => Math.round(f.getBoundingClientRect().left))).size === 1;
    });
    expect(oneColumn).toBe(true);
    await page.locator('.mc-content').evaluate((el) => el.scrollTo(0, 0));
    await shot(page, 'phone-2-form');
    await page.locator('[data-field="stock"]').fill('7');
    await page.getByTestId('mc-record-save').click();
    await page.locator('.mc-toast', { hasText: 'Saved.' }).waitFor();
    await deleteOpen(page, 'Ceramic jug');
    await expect.poll(() => page.locator('.mc-records-count').textContent()).toBe('10 of 12');
    expect(errors).toEqual([]);
  });

  it('the embedded layout works on a phone too', async () => {
    await page.goto(`${srv.base}/panel`);
    await page.locator('.mc-records:not([hidden]) h1', { hasText: 'Shop products' }).waitFor();
    await page.locator('.mc-table tbody tr').first().waitFor();
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('.mc-root') as HTMLElement).position)).toBe('relative');
    await shot(page, 'phone-3-embedded');
    expect(errors).toEqual([]);
  });
});

/**
 * Record collections in /admin, in a real browser (headless Chromium) against
 * the built starter with its demo record store (MOSTO_CMS_DEMO_RECORDS=1: a
 * fake shop's products and categories in memory): list, search, filters,
 * sort, the online/offline toggle, create, edit, delete with confirmation,
 * on a desktop and on a phone, plus the admin mounted inside a host page
 * (`layout: 'embedded'`, /panel). Then selection and bulk changes with two
 * pretend people (lib/demo-roles.ts): a manager who may change every product,
 * and a contributor who sees the products online plus their own and may change
 * only their own.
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
// Cells: the selection checkbox, the photo, then the name.
const names = (page: Page) => rows(page).evaluateAll((trs) => trs.map((tr) => (tr.querySelectorAll('td')[2]?.textContent ?? '').trim()));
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
  // Demo roles too: with no role cookie the CMS's own editor sign-in works as before.
  srv = await startStarter({ MOSTO_CMS_DEMO_RECORDS: '1', MOSTO_CMS_DEMO_ROLES: '1' });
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
    expect(await page.locator('.mc-records:not([hidden]) .mc-table th').allTextContents()).toEqual(['', 'Photo', 'Name (EN)↑', 'Kind', 'Price (EUR)↕', 'In stock↕', 'Online']);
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
        sticky: ths.slice(0, 4).map((th) => getComputedStyle(th).position),
        minFont: Math.min(...[...document.querySelectorAll('.mc-records:not([hidden]) :is(th, td, .mc-chip, .mc-records-count, .mc-filter-label)')].map((e) => parseFloat(getComputedStyle(e).fontSize))),
      };
    });
    expect(table).toEqual({ scrolls: true, fitsScreen: true, sticky: ['sticky', 'sticky', 'sticky', 'static'], minFont: 14 });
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

/* ------------------------- selection, bulk, two roles ------------------------- */

async function asRole(context: BrowserContext, role: 'manager' | 'contributor'): Promise<Page> {
  await context.addCookies([{ name: 'mosto-demo-role', value: role, url: srv.base }]);
  const page = await context.newPage();
  await page.goto(`${srv.base}/admin#forms`);
  await page.getByRole('tab', { name: 'All content', selected: true }).waitFor();
  await openShop(page);
  return page;
}
const row = (page: Page, name: string) => rows(page).filter({ has: page.locator('td', { hasText: new RegExp(`^${name}$`) }) });
const box = (page: Page, name: string) => row(page, name).locator('input.mc-check');
const pill = (page: Page, name: string) => row(page, name).locator('.mc-pill');
async function confirm(page: Page, title: string): Promise<void> {
  const dialog = page.getByRole('alertdialog');
  await expect.poll(() => dialog.locator('h2').textContent()).toBe(title);
  await dialog.getByTestId('mc-dialog-confirm').click();
}

describe('selection and bulk changes, manager and contributor (desktop)', () => {
  let managerCtx: BrowserContext;
  let contributorCtx: BrowserContext;
  let manager: Page;
  let contributor: Page;
  const errors: string[] = [];

  beforeAll(async () => {
    managerCtx = await browser.newContext({ viewport: { width: 1360, height: 860 }, locale: 'en-GB' });
    contributorCtx = await browser.newContext({ viewport: { width: 1360, height: 860 }, locale: 'en-GB' });
    manager = await asRole(managerCtx, 'manager');
    contributor = await asRole(contributorCtx, 'contributor');
    for (const p of [manager, contributor]) p.on('pageerror', (e) => errors.push(e.message));
  });
  afterAll(async () => {
    await managerCtx?.close();
    await contributorCtx?.close();
  });

  it('the manager may select every row and sees every action', async () => {
    expect(await rows(manager).count()).toBe(10);
    expect(await manager.locator('tr[data-locked]').count()).toBe(0);
    expect(await manager.locator('.mc-records:not([hidden]) tbody input.mc-check:disabled').count()).toBe(0);
    await box(manager, 'Sea salt').check();
    await box(manager, 'Serving board').check();
    const bar = manager.getByTestId('mc-bulkbar');
    await expect.poll(() => bar.locator('strong').textContent()).toBe('2 selected');
    expect(await bar.getByRole('button').allTextContents()).toEqual(['Select none', 'Put online', 'Take offline', 'Apply', 'Apply', 'Delete']);
    await shot(manager, 'desktop-1-bulk-bar');
    await manager.getByTestId('mc-bulk-offline').click();
    await shot(manager, 'desktop-2-bulk-confirm');
    await confirm(manager, 'Take 2 items offline?');
    await manager.locator('.mc-toast', { hasText: '2 items changed.' }).waitFor();
    await expect.poll(() => pill(manager, 'Sea salt').textContent()).toBe('Offline');
    await expect.poll(() => pill(manager, 'Serving board').textContent()).toBe('Offline');
    expect(await bar.count()).toBe(0);
  });

  it('the contributor sees the products online plus their own; the others are locked', async () => {
    await contributor.reload();
    await openShop(contributor);
    await expect.poll(() => contributor.locator('.mc-records-count').textContent()).toBe('10 of 10');
    // Sea salt and Serving board went offline: not theirs, not visible any more.
    expect(await names(contributor)).not.toContain('Sea salt');
    expect(await names(contributor)).toContain('Dried oregano'); // their own, offline
    const locked = await contributor.locator('.mc-records:not([hidden]) tr[data-locked]').count();
    expect(locked).toBe(6); // 10 shown, 4 their own
    expect(await row(contributor, 'Carafe').locator('.mc-lock').getAttribute('aria-label')).toBe('Read-only: you can see it but not change it');
    expect(await box(contributor, 'Carafe').isDisabled()).toBe(true);
    await contributor.getByTestId('mc-select-page').check();
    await expect.poll(() => contributor.getByTestId('mc-bulkbar').locator('strong').textContent()).toBe('4 selected');
    await shot(contributor, 'desktop-3-contributor-locked');
  });

  it('a bulk change with a row someone else changed meanwhile: one failure, named, then retried', async () => {
    // The manager changes Olive oil (one of the contributor's) after the contributor's list was read.
    await row(manager, 'Olive oil 500 ml').getByRole('switch').click();
    await manager.locator('.mc-toast', { hasText: '“Olive oil 500 ml” is offline.' }).waitFor();
    await contributor.getByTestId('mc-bulk-field-kind').selectOption('glass');
    await contributor.getByTestId('mc-bulk-apply-kind').click();
    await confirm(contributor, 'Set Kind to “Glass” on 4 items?');
    const report = contributor.getByTestId('mc-bulk-report');
    await expect.poll(() => report.locator('div').first().textContent()).toBe('3 of 4 done. These were not changed:');
    expect(await report.locator('li').allTextContents()).toEqual(['Olive oil 500 ml: someone else changed it meanwhile']);
    expect(await contributor.locator('.mc-toast').count()).toBe(0);
    await expect.poll(() => contributor.getByTestId('mc-bulkbar').locator('strong').textContent()).toBe('1 selected');
    await shot(contributor, 'desktop-4-partial-report');
    await contributor.getByTestId('mc-bulk-retry').click();
    await confirm(contributor, 'Set Kind to “Glass” on 1 item?');
    await contributor.locator('.mc-toast', { hasText: '1 item changed.' }).waitFor();
    await expect.poll(() => row(contributor, 'Olive oil 500 ml').locator('td').nth(3).textContent()).toBe('Glass');
  });

  it('the contributor opens a product of someone else: read-only form, no Save', async () => {
    await row(contributor, 'Carafe').getByRole('button', { name: 'Open Carafe' }).click();
    await contributor.getByTestId('mc-record-readonly').waitFor();
    expect(await contributor.getByTestId('mc-record-save').count()).toBe(0);
    expect(await contributor.getByTestId('mc-record-delete').count()).toBe(0);
    expect(await contributor.locator('[data-field="price"]').isDisabled()).toBe(true);
    await shot(contributor, 'desktop-5-readonly-form');
    await contributor.getByRole('button', { name: 'Back to the list' }).last().click();
  });

  it('the manager deletes a selection after a confirmation', async () => {
    await manager.reload();
    await openShop(manager);
    await box(manager, 'Sea salt').check();
    await box(manager, 'Serving board').check();
    await manager.getByTestId('mc-bulk-delete').click();
    await confirm(manager, 'Delete 2 items?');
    await manager.locator('.mc-toast', { hasText: '2 items deleted.' }).waitFor();
    await expect.poll(() => manager.locator('.mc-records-count').textContent()).toBe('10 of 10');
    expect(await names(manager)).not.toContain('Sea salt');
    expect(errors).toEqual([]);
  });
});

describe('selection and bulk changes on a phone (390 px)', () => {
  let ctx: BrowserContext;
  let page: Page;
  const errors: string[] = [];

  beforeAll(async () => {
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB' });
    page = await asRole(ctx, 'manager');
    page.on('pageerror', (e) => errors.push(e.message));
  });
  afterAll(async () => ctx?.close());

  it('the bar fits the screen with touch-size buttons; online/offline in bulk works', async () => {
    await box(page, 'Carafe').check();
    await box(page, 'Chili oil').check();
    const bar = page.getByTestId('mc-bulkbar');
    await expect.poll(() => bar.locator('strong').textContent()).toBe('2 selected');
    const fit = await bar.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('button, select')] as HTMLElement[];
      return {
        inside: r.left >= 0 && r.right <= window.innerWidth + 1,
        overflow: el.scrollWidth > el.clientWidth + 1,
        minHeight: Math.min(...buttons.filter((b) => b.offsetParent !== null && !b.classList.contains('mc-btn-quiet')).map((b) => b.getBoundingClientRect().height)),
      };
    });
    expect(fit).toEqual({ inside: true, overflow: false, minHeight: 40 });
    await shot(page, 'phone-1-bulk-bar');
    await page.getByTestId('mc-bulk-offline').click();
    await shot(page, 'phone-2-bulk-confirm');
    await confirm(page, 'Take 2 items offline?');
    await page.locator('.mc-toast', { hasText: '2 items changed.' }).waitFor();
    await expect.poll(() => pill(page, 'Carafe').textContent()).toBe('Offline');
    await box(page, 'Carafe').check();
    await box(page, 'Chili oil').check();
    await page.getByTestId('mc-bulk-online').click();
    await confirm(page, 'Put 2 items online?');
    await page.locator('.mc-toast', { hasText: '2 items changed.' }).waitFor();
    expect(errors).toEqual([]);
  });

  it('a contributor on a phone: locked rows, read-only form', async () => {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB' });
    try {
      const p = await asRole(c, 'contributor');
      expect(await p.locator('.mc-records:not([hidden]) tr[data-locked]').count()).toBeGreaterThan(0);
      await shot(p, 'phone-3-contributor-locked');
      await row(p, 'Carafe').getByRole('button', { name: 'Open Carafe' }).click();
      await p.getByTestId('mc-record-readonly').waitFor();
      await shot(p, 'phone-4-readonly-form');
    } finally {
      await c.close();
    }
  });
});

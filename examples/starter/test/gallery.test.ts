/**
 * Photos of a record (a `gallery` field) in /admin, in a real browser
 * (headless Chromium) against the built starter with its demo record store
 * (MOSTO_CMS_DEMO_RECORDS=1, photos kept in memory and served by
 * app/demo-media): upload two generated photos (one large, made smaller in
 * the browser before upload), reorder by button and by drag and drop, set a
 * description, delete with confirmation, on a desktop and on a 390 px phone.
 *
 * Set MOSTO_CMS_GALLERY_SCREENSHOTS=<dir> to save screenshots.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EDITOR, startStarter, type StarterServer } from './server';

let srv: StarterServer;
let browser: Browser;
const shots = process.env.MOSTO_CMS_GALLERY_SCREENSHOTS;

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

async function openProduct(page: Page, name: string): Promise<void> {
  await page.getByTestId('mc-nav-records-shop').click();
  await page.locator('.mc-table tbody tr').first().waitFor();
  await page.locator('.mc-records:not([hidden]) .mc-search input').fill(name);
  await page.locator('.mc-records:not([hidden]) .mc-table tbody tr', { hasText: name }).locator('.mc-open').click();
  await expect.poll(() => page.locator('.mc-record-form h1').textContent()).toBe(name);
  await page.getByTestId('mc-gallery').waitFor();
}

/** A photo drawn in the browser: `big` = 2600×1700 of noise (a PNG of several MB), else a small JPEG. */
async function generated(page: Page, big: boolean, hue: number): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  const b64 = await page.evaluate(
    ([big, hue]) => {
      const c = document.createElement('canvas');
      c.width = big ? 2600 : 640;
      c.height = big ? 1700 : 480;
      const ctx = c.getContext('2d') as CanvasRenderingContext2D;
      const g = ctx.createLinearGradient(0, 0, c.width, c.height);
      g.addColorStop(0, `hsl(${hue} 60% 45%)`);
      g.addColorStop(1, `hsl(${(hue as number) + 60} 60% 75%)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, c.width, c.height);
      if (big) {
        const img = ctx.getImageData(0, 0, c.width, c.height);
        for (let i = 0; i < img.data.length; i += 4) img.data[i] = (img.data[i] as number) ^ ((i * 2654435761) >>> 26);
        ctx.putImageData(img, 0, 0);
      }
      ctx.fillStyle = '#fff';
      ctx.font = `${big ? 160 : 64}px sans-serif`;
      ctx.fillText(big ? 'BIG' : 'small', 40, big ? 220 : 100);
      return c.toDataURL(big ? 'image/png' : 'image/jpeg', 0.9).split(',')[1] as string;
    },
    [big, hue] as const,
  );
  return { name: big ? 'large-photo.png' : 'small-photo.jpg', mimeType: big ? 'image/png' : 'image/jpeg', buffer: Buffer.from(b64, 'base64') };
}

const ids = (page: Page) => page.getByTestId('mc-gallery-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-media-id')));

beforeAll(async () => {
  srv = await startStarter({ MOSTO_CMS_DEMO_RECORDS: '1' });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await srv?.stop();
});

for (const device of ['desktop', 'phone'] as const) {
  describe(`record photos on ${device}`, () => {
    let ctx: BrowserContext;
    let page: Page;
    const errors: string[] = [];
    const product = device === 'desktop' ? 'Linen tablecloth' : 'Cotton napkins';

    beforeAll(async () => {
      ctx = await browser.newContext(
        device === 'desktop'
          ? { viewport: { width: 1360, height: 900 }, locale: 'en-GB' }
          : { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB' },
      );
      page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
    });
    afterAll(async () => ctx?.close());

    it('uploads two generated photos; the large one is made smaller before upload', async () => {
      await signIn(page);
      await openProduct(page, product);
      await expect.poll(() => page.locator('.mc-gallery-note').textContent()).toContain('Photos are saved at once');
      const big = await generated(page, true, 200);
      const small = await generated(page, false, 20);
      expect(big.buffer.length).toBeGreaterThan(3_000_000);
      const requests: number[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().endsWith('/api/mosto-cms') && (r.postData() ?? '').includes('"uploadRecordMedia"')) requests.push((r.postData() ?? '').length);
      });
      await page.getByTestId('mc-gallery-input').setInputFiles([big, small]);
      await expect.poll(() => page.getByTestId('mc-gallery-item').count(), { timeout: 20_000 }).toBe(2);
      await page.locator('.mc-toast', { hasText: '2 photos added.' }).waitFor();
      // Every request body stayed far below the 4.5 MB limit of serverless functions.
      expect(requests).toHaveLength(2);
      expect(Math.max(...requests)).toBeLessThan(3_500_000);
      const done = await page.locator('.mc-upload-done').allTextContents();
      expect(done[0]).toMatch(/large-photo\.png.*Uploaded \((\d+ KB|[0-2](\.\d)? MB)\)/);
      // The photos are served and decoded.
      await expect.poll(() => page.locator('.mc-photo-img').evaluateAll((imgs) => imgs.every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
      const widths = await page.locator('.mc-photo-img').evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).naturalWidth));
      expect(widths[0]).toBe(2000);
      expect(await page.locator('[data-testid=mc-gallery-item] .mc-photo-badge').textContent()).toBe('Cover');
      await shot(page, `${device}-1-uploaded`);
    });

    it('reorders with the buttons and by drag and drop', async () => {
      const before = await ids(page);
      await page.getByRole('button', { name: 'Move photo 1 later' }).click();
      await expect.poll(() => ids(page)).toEqual([before[1], before[0]]);
      await expect.poll(() => page.locator('[role=status]').last().textContent()).toBe('Photo moved to position 2.');
      if (device === 'desktop') {
        const items = page.getByTestId('mc-gallery-item');
        await items.nth(1).dragTo(items.nth(0));
        await expect.poll(() => ids(page)).toEqual(before);
      }
    });

    it('sets a description with a counter', async () => {
      const input = page.getByTestId('mc-gallery-alt').first();
      await input.fill('Tablecloth on a wooden table');
      await expect.poll(() => page.locator('.mc-photo-alt').first().textContent()).toContain('28 / 120');
      await page.getByTestId('mc-gallery-alt-save').click();
      await page.locator('.mc-toast', { hasText: 'Description saved.' }).waitFor();
      await expect.poll(() => page.locator('.mc-photo-img').first().getAttribute('alt')).toBe('Tablecloth on a wooden table');
      await shot(page, `${device}-2-described`);
    });

    it('deletes a photo after a confirmation', async () => {
      const before = await ids(page);
      await page.getByRole('button', { name: 'Delete photo 2' }).click();
      const dialog = page.getByRole('alertdialog');
      await expect.poll(() => dialog.locator('h2').textContent()).toBe('Delete this photo?');
      await shot(page, `${device}-3-confirm`);
      await dialog.getByRole('button', { name: 'Yes, delete the photo' }).click();
      await page.locator('.mc-toast', { hasText: 'Photo deleted.' }).waitFor();
      await expect.poll(() => ids(page)).toEqual([before[0]]);
    });

    it('fits the screen: no sideways scrolling, 40 px touch targets', async () => {
      const fits = await page.evaluate(() => {
        const g = document.querySelector('[data-testid=mc-gallery]') as HTMLElement;
        const r = g.getBoundingClientRect();
        const buttons = [...g.querySelectorAll('.mc-photo-btn')].map((b) => b.getBoundingClientRect());
        const scroller = document.querySelector('.mc-content') as HTMLElement;
        return { inside: r.left >= 0 && r.right <= window.innerWidth + 1, targets: buttons.length > 0 && buttons.every((b) => b.width >= 40 && b.height >= 40), noSideways: scroller.scrollWidth <= scroller.clientWidth + 1 };
      });
      expect(fits).toEqual({ inside: true, targets: true, noSideways: true });
      await page.getByTestId('mc-gallery').scrollIntoViewIfNeeded();
      await shot(page, `${device}-4-grid`);
      expect(errors).toEqual([]);
    });
  });
}

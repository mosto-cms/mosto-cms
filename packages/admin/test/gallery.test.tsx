// @vitest-environment happy-dom
/**
 * The photo grid of `gallery` fields, against the real core and the memory
 * record adapter with photo storage (a fake shop). Image decoding and canvas
 * encoding are stubbed (no browser image codecs here). Fake data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CmsError, createCms, createMemoryAdapter, createMemoryRecordAdapter, defineSchema, handleRequest, negotiateProtocol, type MemoryRecordAdapter, type RecordAdapter } from '@mosto-cms/core';
import { TINY_JPEG_BASE64, TINY_PNG_BASE64 } from '@mosto-cms/core/testing';

import { GALLERY_MAX_DIMENSION, GALLERY_QUALITY, prepareGalleryUpload, type CanvasLike, type ImageTools } from '../src/compress.js';
import { galleryImageTools } from '../src/gallery.js';
import { MostoAdmin } from '../src/index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const schema = defineSchema({
  version: 2,
  site: { name: 'Corner Shop' },
  locales: ['en'],
  collections: [
    {
      key: 'products',
      storage: 'records',
      label: 'Products',
      titleField: 'name',
      rowRights: true,
      fields: [
        { path: 'name', kind: 'text', label: 'Name', required: true },
        { path: 'photos', kind: 'gallery', label: 'Photos', maxItems: 4, altMaxLength: 20, accept: ['image/jpeg', 'image/png', 'image/webp'] },
      ],
      list: { columns: ['photos', 'name'], sort: { fields: ['name'], default: { field: 'name', dir: 'asc' } } },
    },
  ],
});

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const png = (name = 'a.png') => new File([bytes(TINY_PNG_BASE64)], name, { type: 'image/png' });
const jpeg = (name = 'b.jpg') => new File([bytes(TINY_JPEG_BASE64)], name, { type: 'image/jpeg' });
const WEBP = new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBPVP8 ')]);

/** Decoding answers with fixed dimensions; the canvas encodes a tiny WebP of a chosen size. */
function tools(dims: { width: number; height: number } | null, encodedSize = WEBP.length): ImageTools & { draws: Array<{ w: number; h: number; type?: string; quality?: number }> } {
  const draws: Array<{ w: number; h: number; type?: string; quality?: number }> = [];
  return {
    draws,
    async decode() {
      return dims ? { ...dims, image: {}, close() {} } : null;
    },
    canvas() {
      const c: CanvasLike = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toBlob(cb, type, quality) {
          draws.push({ w: c.width, h: c.height, type, quality });
          const body = new Uint8Array(Math.max(encodedSize, WEBP.length));
          body.set(WEBP);
          cb(new Blob([body], { type: type ?? 'image/png' }));
        },
      };
      return c;
    },
  };
}

let memory: MemoryRecordAdapter;
let records: RecordAdapter;
type Call = { op?: string; input?: Record<string, unknown> };
let calls: Call[];
let refuseOp: string | null;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  calls = [];
  refuseOp = null;
  memory = createMemoryRecordAdapter({
    rows: { products: [{ id: 'p-1', values: { name: 'Blue lamp' } }, { id: 'p-2', values: { name: 'Locked chair' } }] },
    canWrite: (_c, row) => row.id !== 'p-2',
    media: { photos: { products: { 'p-1': { photos: [{ id: 'ph-1', alt: 'Front' }, { id: 'ph-2' }] }, 'p-2': { photos: [{ id: 'ph-9' }] } } } },
  });
  records = memory;
  galleryImageTools.current = tools({ width: 1, height: 1 });
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ op: body.op, input: body.input });
    if (refuseOp && body.op === refuseOp) {
      const err = new CmsError('forbidden', 'no');
      return new Response(JSON.stringify({ ok: false, protocol: 'mosto-cms/2', error: err.toJSON() }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    const cms = createCms({
      schema,
      adapter: createMemoryAdapter({}),
      protocol: negotiateProtocol(headers.get('x-mosto-protocol')),
      records,
      principal: { id: 'anna', email: 'anna@example.com', name: 'Anna', roles: [], via: 'editor-session' },
    });
    const r = await handleRequest(cms, body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  });
  window.location.hash = '#forms';
  window.localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  galleryImageTools.current = undefined;
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
  });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
const byText = (sel: string, text: string) => $$(sel).find((e) => e.textContent?.includes(text));
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => (el as HTMLElement).click());
  await flush();
}
async function type(el: HTMLInputElement | null | undefined, value: string) {
  if (!el) throw new Error('input not found');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}
async function pick(files: File[]) {
  const input = $<HTMLInputElement>('[data-testid=mc-gallery-input]')!;
  await act(async () => {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
  await flush();
}
async function open(name = 'Blue lamp', lang: 'en' | 'it' = 'en') {
  await act(async () => root.render(<MostoAdmin language={lang} editor={{ email: 'anna@example.com', name: 'Anna' }} />));
  await flush();
  await click($('[data-testid=mc-nav-records-products]'));
  await click(byText('.mc-table tbody tr', name)?.querySelector('.mc-open'));
}
const ids = () => $$('[data-testid=mc-gallery-item]').map((li) => li.getAttribute('data-media-id'));
const opsOf = (op: string) => calls.filter((c) => c.op === op);

describe('the photo grid', () => {
  it('shows the photos in order with the cover badge, and says photos save at once', async () => {
    await open();
    expect(ids()).toEqual(['ph-1', 'ph-2']);
    expect($('[data-testid=mc-gallery-item] .mc-photo-badge')?.textContent).toBe('Cover');
    expect($$('.mc-photo-badge')).toHaveLength(1);
    expect($('.mc-gallery-note')?.textContent).toContain('Photos are saved at once');
    expect($('.mc-gallery-note')?.textContent).toContain('“Save”');
    expect(byText('.mc-count', '2 of 4 photos')).toBeTruthy();
    expect($<HTMLImageElement>('.mc-photo-img')?.alt).toBe('Front');
    expect($$<HTMLImageElement>('.mc-photo-img')[1]?.alt).toBe('Photo 2');
  });

  it('the list shows the cover as a thumbnail', async () => {
    await act(async () => root.render(<MostoAdmin language="en" editor={{ email: 'anna@example.com', name: 'Anna' }} />));
    await flush();
    await click($('[data-testid=mc-nav-records-products]'));
    const thumb = $<HTMLImageElement>('.mc-table tbody tr .mc-cell-thumb');
    expect(thumb?.getAttribute('src')).toMatch(/^\/media\/products\/p-1\/ph-1\.jpg$/);
  });

  it('a new item asks to be created first', async () => {
    await act(async () => root.render(<MostoAdmin language="en" editor={{ email: 'anna@example.com', name: 'Anna' }} />));
    await flush();
    await click($('[data-testid=mc-nav-records-products]'));
    await click(byText('button', 'New'));
    expect($('[data-testid=mc-gallery]')?.textContent).toContain('Create the item first, then add its photos.');
    expect($('[data-testid=mc-gallery-input]')).toBeNull();
  });

  it('uploads several photos one after the other, each saved at once', async () => {
    await open();
    await pick([png('one.png'), jpeg('two.jpg')]);
    expect(opsOf('uploadRecordMedia').map((c) => c.input?.contentType)).toEqual(['image/png', 'image/jpeg']);
    expect(opsOf('uploadRecordMedia').every((c) => !('filename' in (c.input ?? {})))).toBe(true);
    expect(ids()).toHaveLength(4);
    expect(memory.mediaRows('products', 'p-1', 'photos')).toHaveLength(4);
    expect($('.mc-toast')?.textContent).toBe('2 photos added.');
    expect($$('.mc-upload-done').map((x) => x.textContent)).toEqual([expect.stringMatching(/one\.png.*Uploaded \(1 KB\)/), expect.stringMatching(/two\.jpg.*Uploaded \(1 KB\)/)]);
    expect(opsOf('updateEntry')).toHaveLength(0);
    // Full: the add button is disabled.
    expect($<HTMLButtonElement>('[data-testid=mc-gallery-add]')?.disabled).toBe(true);
  });

  it('upload refused by the store: an error on that file, the grid unchanged', async () => {
    await open();
    refuseOp = 'uploadRecordMedia';
    await pick([png()]);
    expect(ids()).toEqual(['ph-1', 'ph-2']);
    expect($('.mc-upload-error')?.textContent).toContain('You are not allowed to change these photos');
    expect($('.mc-toast')).toBeNull();
  });

  it('a file the gallery cannot take is refused before sending', async () => {
    await open();
    galleryImageTools.current = tools(null);
    await pick([new File([new Uint8Array(10)], 'scan.heic', { type: 'image/heic' })]);
    expect(opsOf('uploadRecordMedia')).toHaveLength(0);
    expect($('.mc-upload-error')?.textContent).toContain('not accepted here (JPEG, PNG, WebP)');
  });

  it('drop files on the zone to upload them', async () => {
    await open();
    const zone = $('[data-testid=mc-gallery-drop]')!;
    await act(async () => {
      const over = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'], files: [] } });
      zone.dispatchEvent(over);
    });
    await flush();
    expect(zone.className).toContain('mc-dropzone-over');
    await act(async () => {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [png()] } });
      zone.dispatchEvent(drop);
    });
    await flush();
    await flush();
    expect(opsOf('uploadRecordMedia')).toHaveLength(1);
    expect(ids()).toHaveLength(3);
  });

  it('reorders with the buttons (keyboard and touch); the cover moves; focus stays on the moved photo', async () => {
    await open();
    const later = $$<HTMLButtonElement>('[data-testid=mc-gallery-later]')[0]!;
    expect(later.getAttribute('aria-label')).toBe('Move photo 1 later');
    await click(later);
    expect(ids()).toEqual(['ph-2', 'ph-1']);
    expect(opsOf('reorderRecordMedia')[0]?.input?.order).toEqual(['ph-2', 'ph-1']);
    expect($('[data-media-id=ph-2] .mc-photo-badge')?.textContent).toBe('Cover');
    expect(document.activeElement?.getAttribute('data-mc-focus')).toBe('up-ph-1');
    expect(memory.mediaRows('products', 'p-1', 'photos').sort((a, b) => a.position - b.position).map((r) => r.id)).toEqual(['ph-2', 'ph-1']);
    expect($('[role=status]')?.textContent).toBe('Photo moved to position 2.');
  });

  it('a refused reorder rolls back', async () => {
    await open();
    refuseOp = 'reorderRecordMedia';
    await click($$('[data-testid=mc-gallery-earlier]')[1]);
    expect(ids()).toEqual(['ph-1', 'ph-2']);
    expect($('.mc-notice-error')?.textContent).toContain('You are not allowed to change these photos');
  });

  it('reorders by drag and drop', async () => {
    await open();
    const [a, b] = $$('[data-testid=mc-gallery-item]');
    const dt = { types: ['text/plain'], setData() {}, effectAllowed: '' };
    await act(async () => {
      const start = new Event('dragstart', { bubbles: true });
      Object.defineProperty(start, 'dataTransfer', { value: dt });
      b!.dispatchEvent(start);
    });
    await act(async () => {
      const over = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'dataTransfer', { value: dt });
      a!.dispatchEvent(over);
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: dt });
      a!.dispatchEvent(drop);
    });
    await flush();
    expect(ids()).toEqual(['ph-2', 'ph-1']);
    expect(opsOf('reorderRecordMedia')).toHaveLength(1);
  });

  it('description: counter, save, too long refused before sending, Escape reverts', async () => {
    await open();
    const input = $$<HTMLInputElement>('[data-testid=mc-gallery-alt]')[1]!;
    await type(input, 'Side view');
    expect(input.parentElement?.textContent).toContain('9 / 20');
    await click($('[data-testid=mc-gallery-alt-save]'));
    expect(opsOf('updateRecordMedia')[0]?.input).toMatchObject({ mediaId: 'ph-2', alt: 'Side view' });
    expect(memory.mediaRows('products', 'p-1', 'photos').find((r) => r.id === 'ph-2')?.alt).toBe('Side view');
    expect($('.mc-toast')?.textContent).toBe('Description saved.');
    await type(input, 'x'.repeat(21));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await click($('[data-testid=mc-gallery-alt-save]'));
    expect(opsOf('updateRecordMedia')).toHaveLength(1);
    expect($('.mc-notice-error')?.textContent).toBe('Too long: at most 20 characters.');
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await flush();
    expect(input.value).toBe('Side view');
  });

  it('a refused description rolls back and keeps the draft', async () => {
    await open();
    refuseOp = 'updateRecordMedia';
    const input = $$<HTMLInputElement>('[data-testid=mc-gallery-alt]')[0]!;
    await type(input, 'New words');
    await click($('[data-testid=mc-gallery-alt-save]'));
    expect($<HTMLImageElement>('.mc-photo-img')?.alt).toBe('Front');
    expect(input.value).toBe('New words');
    expect($('.mc-notice-error')).toBeTruthy();
  });

  it('deletes after a confirmation; cancel keeps it; a partial failure says so and offers a reload', async () => {
    await open();
    await click($$('[data-testid=mc-gallery-delete]')[0]);
    expect($('[role=alertdialog]')?.textContent).toContain('Delete this photo?');
    await click(byText('[role=alertdialog] button', 'Cancel'));
    expect(opsOf('removeRecordMedia')).toHaveLength(0);
    await click($$('[data-testid=mc-gallery-delete]')[0]);
    await click(byText('[role=alertdialog] button', 'Yes, delete the photo'));
    expect(ids()).toEqual(['ph-2']);
    expect(memory.objects().some((p) => p.includes('ph-1'))).toBe(false);
    expect($('.mc-toast')?.textContent).toBe('Photo deleted.');
    expect(document.activeElement?.getAttribute('data-mc-focus')).toBe('del-ph-2');
  });

  it('a partial failure on delete is never shown as deleted', async () => {
    await open();
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.op === 'removeRecordMedia') {
        calls.push({ op: body.op, input: body.input });
        return new Response(JSON.stringify({ ok: false, protocol: 'mosto-cms/2', error: { code: 'partial_failure', message: 'x', details: { done: ['file'], failed: ['row'] } } }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return original(url, init);
    });
    await click($$('[data-testid=mc-gallery-delete]')[0]);
    await click(byText('[role=alertdialog] button', 'Yes, delete the photo'));
    expect($('.mc-notice-error')?.textContent).toContain('The photo file was deleted, but the photo is still listed');
    expect(byText('.mc-notice-error button', 'Reload photos')).toBeTruthy();
    expect($('.mc-toast')).toBeNull();
  });

  it('read-only when the store refuses changes: no tools, a note', async () => {
    memory = createMemoryRecordAdapter({
      rows: { products: [{ id: 'p-2', values: { name: 'Locked chair' } }] },
      canWrite: () => false,
      media: { photos: { products: { 'p-2': { photos: [{ id: 'ph-9' }] } } } },
    });
    records = { ...memory, permissions: memory.permissions! };
    await open('Locked chair');
    expect(ids()).toEqual(['ph-9']);
    expect($('[data-testid=mc-gallery-input]')).toBeNull();
    expect($('[data-testid=mc-gallery-delete]')).toBeNull();
  });

  it('speaks Italian', async () => {
    await open('Blue lamp', 'it');
    expect($('.mc-photo-badge')?.textContent).toBe('Copertina');
    expect($('.mc-gallery-note')?.textContent).toContain('Le foto si salvano subito');
    expect($('[data-testid=mc-gallery-add]')?.textContent).toBe('Aggiungi foto');
    expect($$('[data-testid=mc-gallery-later]')[0]?.getAttribute('aria-label')).toBe('Sposta dopo la foto 1');
  });
});

describe('compression before upload', () => {
  const big = (size: number, type = 'image/jpeg') => ({ type, size, slice: () => new Blob() }) as unknown as File;

  it('keeps a small accepted photo as it is', async () => {
    const t = tools({ width: 800, height: 600 });
    const r = await prepareGalleryUpload(png(), { accept: ['image/png', 'image/webp'], maxBytes: 3_000_000 }, t);
    expect(r).toMatchObject({ compressed: false, type: 'image/png' });
    expect(t.draws).toHaveLength(0);
  });

  it('redraws a large photo at most 2000 px as WebP at 0.82', async () => {
    const t = tools({ width: 6000, height: 4000 }, 900_000);
    const r = await prepareGalleryUpload(big(9_000_000), { accept: ['image/jpeg', 'image/webp'], maxBytes: 3_000_000 }, t);
    expect(r).toMatchObject({ compressed: true, type: 'image/webp', width: GALLERY_MAX_DIMENSION, height: 1333 });
    expect(t.draws).toEqual([{ w: 2000, h: 1333, type: 'image/webp', quality: GALLERY_QUALITY }]);
  });

  it('JPEG when WebP is not accepted; lower quality and size until under the target', async () => {
    const t = tools({ width: 4000, height: 4000 }, 3_200_000);
    const r = await prepareGalleryUpload(big(8_000_000), { accept: ['image/jpeg'], maxBytes: 4_000_000 }, t);
    expect(t.draws.map((d) => [d.w, d.type, d.quality])).toEqual([
      [2000, 'image/jpeg', 0.82],
      [2000, 'image/jpeg', 0.72],
      [1600, 'image/jpeg', 0.62],
      [1280, 'image/jpeg', 0.6],
    ]);
    expect(r.compressed).toBe(true);
  });

  it('too large even after compression, or not decodable and not accepted: refused', async () => {
    await expect(prepareGalleryUpload(big(8_000_000), { accept: ['image/jpeg'], maxBytes: 1_000_000 }, tools({ width: 4000, height: 4000 }, 2_000_000))).rejects.toThrow('too_large');
    await expect(prepareGalleryUpload(big(100, 'image/heic'), { accept: ['image/jpeg'], maxBytes: 1_000_000 }, tools(null))).rejects.toThrow('unsupported');
  });

  it('an AVIF or PNG is kept only when already small', async () => {
    const t = tools({ width: 1200, height: 800 }, 400_000);
    const small = await prepareGalleryUpload(big(300_000, 'image/avif'), { accept: ['image/avif', 'image/webp'], maxBytes: 3_000_000 }, t);
    expect(small).toMatchObject({ compressed: false, type: 'image/avif' });
    const large = await prepareGalleryUpload(big(2_000_000, 'image/png'), { accept: ['image/png', 'image/webp'], maxBytes: 3_000_000 }, t);
    expect(large).toMatchObject({ compressed: true, type: 'image/webp' });
  });
});

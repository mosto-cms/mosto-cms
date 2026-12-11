// @vitest-environment happy-dom
/**
 * Record collections in the admin, against the real core: every protocol
 * call of the admin goes through `createCms` + `handleRequest`, with a memory
 * file adapter (page copy) and the memory record adapter (a fake shop:
 * products and categories). Fake data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CmsError,
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  defineSchema,
  handleRequest,
  negotiateProtocol,
  PROTOCOL_HEADER,
  type MemoryRecordAdapter,
  type RecordAdapter,
} from '@mosto-cms/core';

import { MostoAdmin } from '../src/index.js';
import { ADMIN_CSS } from '../src/styles.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const schema = defineSchema({
  version: 2,
  site: { name: 'Corner Shop' },
  locales: ['en', 'it'],
  collections: [
    {
      key: 'home',
      file: 'content/home.json',
      idField: 'id',
      type: 'single',
      label: { en: 'Home page', it: 'Pagina iniziale' },
      fields: [{ path: 'en.title', kind: 'text', label: 'Headline', maxLength: 40 }],
    },
    {
      key: 'categories',
      storage: 'records',
      label: { en: 'Categories', it: 'Categorie' },
      titleField: 'name',
      fields: [{ path: 'name', kind: 'text', label: 'Name', required: true }],
      list: { search: ['name'], sort: { fields: ['name'], default: { field: 'name', dir: 'asc' } } },
    },
    {
      key: 'products',
      storage: 'records',
      label: { en: 'Products', it: 'Prodotti' },
      titleField: '{locale}.name',
      fields: [
        { path: 'en.name', kind: 'text', label: { en: 'Name', it: 'Nome' }, required: true, maxLength: 40 },
        { path: 'it.name', kind: 'text', label: { en: 'Name', it: 'Nome' } },
        { path: 'description', kind: 'multiline', label: 'Description' },
        { path: 'price', kind: 'number', label: { en: 'Price', it: 'Prezzo' }, min: 0, step: 0.01 },
        { path: 'stock', kind: 'number', label: 'Stock', integer: true, min: 0 },
        {
          path: 'kind',
          kind: 'select',
          label: 'Kind',
          options: [
            { value: 'lamp', label: { en: 'Lamp', it: 'Lampada' } },
            { value: 'chair', label: { en: 'Chair', it: 'Sedia' } },
            { value: 'table', label: { en: 'Table', it: 'Tavolo' } },
          ],
        },
        { path: 'online', kind: 'boolean', label: 'Online' },
        { path: 'category', kind: 'relation', label: 'Category', target: 'categories' },
        { path: 'launchedOn', kind: 'date', label: 'Launch date' },
        { path: 'cover', kind: 'image', label: 'Cover' },
        { path: 'updatedAt', kind: 'date', time: true, label: 'Last change', readOnly: true },
      ],
      list: {
        columns: ['cover', 'en.name', 'kind', 'price', 'online'],
        search: ['en.name', 'it.name'],
        filters: [
          { field: 'kind', op: 'in' },
          { field: 'price', op: 'range', label: 'Price' },
          { field: 'category', op: 'eq' },
        ],
        sort: { fields: ['en.name', 'price'], default: { field: 'en.name', dir: 'asc' } },
        pageSize: 5,
      },
      status: { field: 'online', published: true, draft: false },
      rowRights: true,
    },
  ],
});

type Row = { id: string; values: Record<string, string | number | boolean | null> };
const product = (id: string, name: string, kind: string, price: number, extra: Row['values'] = {}): Row => ({
  id,
  values: { 'en.name': name, 'it.name': null, price, stock: 3, kind, online: true, category: 'c-1', cover: `/media/${id}.png`, updatedAt: '2026-03-01T10:00:00.000Z', ...extra },
});
const seedRows = () => ({
  categories: [
    { id: 'c-1', values: { name: 'Lighting' } },
    { id: 'c-2', values: { name: 'Seating' } },
    { id: 'c-3', values: { name: 'Tables' } },
  ],
  products: [
    product('p-1', 'Blue lamp', 'lamp', 49.9),
    product('p-2', 'Desk lamp', 'lamp', 89, { online: false }),
    product('p-3', 'Oak chair', 'chair', 120, { category: 'c-2' }),
    product('p-4', 'Bar stool', 'chair', 75, { category: 'c-2' }),
    product('p-5', 'Round table', 'table', 310, { category: 'c-3' }),
    product('p-6', 'Floor lamp', 'lamp', 140),
    product('p-7', 'Garden chair', 'chair', 35, { category: 'c-2' }),
    product('p-8', 'Archived table', 'table', 99, { category: 'c-3' }),
  ],
});

let memory: MemoryRecordAdapter;
/** The schema the fake server runs (bulk tests swap in a variant). */
let serverSchema: typeof schema;
/** Roles of the signed-in person on the fake server. */
let serverRoles: string[];
let records: RecordAdapter;
let serverProtocol: 'negotiate' | 'mosto-cms/1';
/** Per-row rights for the UI (the store stays the gate either way). */
let permissionHints: boolean;
type Call = { op?: string; input?: Record<string, unknown>; protocolHeader: string | null };
let calls: Call[];

function makeRecords(): void {
  memory = createMemoryRecordAdapter({
    rows: seedRows(),
    // Like row-level security: the archived product refuses changes.
    canWrite: (_c, row) => row.id !== 'p-8',
    newId: (c, n) => `${c.key === 'products' ? 'p' : 'c'}-new-${n}`,
    history: {
      seed: { products: { 'p-8': [{ id: 'h-0', date: '2026-02-01T10:00:00.000Z', op: 'update', actor: { label: 'maria@example.com' }, changes: [{ path: 'price', before: 120, after: 99 }] }] } },
    },
  });
  // A store constraint the schema cannot express: product names are unique.
  const { permissions: _hints, ...rest } = memory;
  records = {
    ...rest,
    ...(permissionHints ? { permissions: memory.permissions } : {}),
    name: 'shop',
    async create(c, values, ctx) {
      if (c.key === 'products' && values['en.name'] === 'Blue lamp') {
        throw new CmsError('validation_failed', 'duplicate name', { issues: [{ path: 'en.name', code: 'format', message: 'already used' }] });
      }
      return memory.create(c, values, ctx);
    },
  };
}

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  calls = [];
  serverProtocol = 'negotiate';
  permissionHints = false;
  serverSchema = schema;
  serverRoles = [];
  makeRecords();
  const files = createMemoryAdapter({ 'content/home.json': JSON.stringify({ id: 'home', en: { title: 'Welcome' } }) });
  window.location.hash = '#forms';
  window.localStorage.clear();
  document.documentElement.style.overflow = '';
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ op: body.op, input: body.input, protocolHeader: headers.get(PROTOCOL_HEADER) });
    const protocol = serverProtocol === 'negotiate' ? negotiateProtocol(headers.get(PROTOCOL_HEADER)) : 'mosto-cms/1';
    const cms = createCms({
      schema: serverSchema,
      adapter: files,
      protocol,
      records,
      principal: { id: 'anna', email: 'anna@example.com', name: 'Anna', roles: serverRoles, via: 'host-session' },
      author: { name: 'Anna', email: 'anna@example.com' },
    });
    const r = await handleRequest(cms, body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  });
/** Past the search/filter debounce. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 380));
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
const byText = (sel: string, text: string | RegExp) => $$(sel).find((e) => (typeof text === 'string' ? e.textContent?.includes(text) : text.test(e.textContent ?? '')));
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => (el as HTMLElement).click());
  await flush();
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) {
  if (!el) throw new Error('input not found');
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}
async function key(el: Element | null, k: string) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
  });
  await flush();
}
const editor = { email: 'anna@example.com', name: 'Anna' };
async function render(props: Partial<Parameters<typeof MostoAdmin>[0]> = {}) {
  await act(async () => root.render(<MostoAdmin language="en" editor={editor} {...props} />));
  await flush();
}
async function openProducts() {
  await render();
  await click($('[data-testid=mc-nav-records-products]'));
  await flush();
}
const names = () => $$('.mc-table tbody tr').map((tr) => tr.querySelectorAll('td')[1]?.textContent);
const opsOf = (op: string) => calls.filter((c) => c.op === op);
/** A label's visible name, without the locale badge, the screen-reader extras and the required mark. */
const labelName = (l: Element) => {
  const c = l.cloneNode(true) as Element;
  c.querySelectorAll('.mc-locale,.mc-sr,.mc-required').forEach((x) => x.remove());
  return c.textContent?.replace(/\s+/g, ' ').trim() ?? '';
};
const title = () => $('.mc-record-form .mc-page-title')?.textContent ?? $('.mc-records:not([hidden]) .mc-page-title')?.textContent;
const field = (label: string) => {
  const l = $$<HTMLLabelElement>('.mc-record-form label.mc-label').find((x) => labelName(x) === label);
  const id = l?.getAttribute('for');
  return id ? document.getElementById(id) : null;
};
const errorOf = (label: string) => {
  const input = field(label);
  const ids = (input?.getAttribute('aria-describedby') ?? '').split(' ');
  return ids.map((i) => document.getElementById(i)).find((e) => e?.classList.contains('mc-field-error'))?.textContent ?? null;
};
async function openRow(name: string) {
  await click(byText('.mc-table tbody tr', name)?.querySelector('.mc-open'));
  await flush();
}

describe('protocol and navigation', () => {
  it('asks for mosto-cms/2 and lists record collections next to the file content', async () => {
    await render();
    expect(calls.every((c) => c.protocolHeader === 'mosto-cms/2')).toBe(true);
    expect(byText('.mc-nav-title', 'Lists')).toBeTruthy();
    expect($$('.mc-nav-item').map((b) => b.textContent)).toEqual(['Home page', 'Categories', 'Products']);
    // File content still opens in the forms editor.
    await click(byText('.mc-nav-item', 'Home page'));
    expect(($('.mc-content input') as HTMLInputElement).value).toBe('Welcome');
  });

  it('keeps working against a server that only speaks mosto-cms/1 (no record collections)', async () => {
    serverProtocol = 'mosto-cms/1';
    await render();
    expect(byText('.mc-nav-title', 'Lists')).toBeUndefined();
    await click(byText('.mc-nav-item', 'Home page'));
    await type($<HTMLInputElement>('.mc-content input'), 'Hello');
    await click($('[data-testid=mc-publish]'));
    expect(opsOf('publish')[0]?.input).toMatchObject({ changes: [{ collection: 'home', id: 'home', path: 'en.title', value: 'Hello', before: 'Welcome' }] });
    expect($('.mc-toast')?.textContent).toBe('Published. Your site updates in a few seconds.');
  });
});

describe('only lists in scope', () => {
  it('opens on the lists and hides the visual editor and the publish history', async () => {
    window.location.hash = '#visual';
    serverSchema = { ...schema, collections: schema.collections.filter((c) => c.key !== 'home') } as unknown as typeof schema;
    await render({ collection: 'products' });
    expect($$('.mc-tab').map((b) => b.textContent)).toEqual(['All content']);
    expect($('.mc-tab')?.getAttribute('aria-selected')).toBe('true');
    expect($$('.mc-nav-item').map((b) => b.textContent)).toEqual(['Categories', 'Products']);
    expect(title()).toBe('Products');
  });
});

describe('list view', () => {
  it('shows the configured columns, thumbnails, status pills, a count and server pages', async () => {
    await openProducts();
    expect(title()).toBe('Products');
    expect($$('.mc-table th').map((th) => th.textContent?.replace(/[↑↓↕]/g, '').trim())).toEqual(['Cover', 'Name (EN)', 'Kind', 'Price', 'Online']);
    expect(names()).toEqual(['Archived table', 'Bar stool', 'Blue lamp', 'Desk lamp', 'Floor lamp']);
    expect($('.mc-records-count')?.textContent).toBe('5 of 8');
    expect($$('.mc-table tbody img.mc-cell-thumb')[0]?.getAttribute('src')).toBe('/media/p-8.png');
    expect(byText('.mc-table tbody tr', 'Desk lamp')?.querySelector('.mc-pill')?.textContent).toBe('Offline');
    expect(byText('.mc-table tbody tr', 'Blue lamp')?.querySelector('.mc-pill')?.getAttribute('aria-checked')).toBe('true');
    expect(byText('.mc-table tbody tr', 'Blue lamp')?.textContent).toContain('Lamp');
    const q = opsOf('queryEntries').find((c) => c.input?.collection === 'products')?.input;
    expect(q).toMatchObject({ collection: 'products', limit: 5, withPermissions: true, withTotal: true });

    await click($('[data-testid=mc-load-more]'));
    expect(names()).toHaveLength(8);
    expect(opsOf('queryEntries').at(-1)?.input?.cursor).toBeTruthy();
    expect($('[data-testid=mc-load-more]')).toBeNull();
    expect($('.mc-records-count')?.textContent).toBe('8 of 8');
  });

  it('searches after a pause (one query), filters with chips and ranges, and says when nothing matches', async () => {
    await openProducts();
    const before = opsOf('queryEntries').length;
    const search = $<HTMLInputElement>('.mc-search input');
    await type(search, 'l');
    await type(search, 'la');
    await type(search, 'lamp');
    expect(opsOf('queryEntries').length).toBe(before);
    await settle();
    expect(opsOf('queryEntries').length).toBe(before + 1);
    expect(opsOf('queryEntries').at(-1)?.input?.search).toBe('lamp');
    expect(names()).toEqual(['Blue lamp', 'Desk lamp', 'Floor lamp']);

    await type(search, '');
    await click(byText('.mc-chip', 'Chair'));
    await settle();
    expect(opsOf('queryEntries').at(-1)?.input?.filters).toEqual([{ field: 'kind', op: 'in', value: ['chair'] }]);
    expect(names()).toEqual(['Bar stool', 'Garden chair', 'Oak chair']);
    expect(byText('.mc-chip', 'Chair')?.getAttribute('aria-pressed')).toBe('true');

    await type($<HTMLInputElement>('.mc-filter-range input'), '70');
    await settle();
    expect(opsOf('queryEntries').at(-1)?.input?.filters).toEqual([
      { field: 'kind', op: 'in', value: ['chair'] },
      { field: 'price', op: 'range', value: { min: 70 } },
    ]);
    expect(names()).toEqual(['Bar stool', 'Oak chair']);

    await type(search, 'nothing like this');
    await settle();
    expect($('.mc-records-empty')?.textContent).toContain('No results');
    await click(byText('button', 'Clear filters'));
    await settle();
    expect(names()).toHaveLength(5);
  });

  it('filters by a relation and sorts only by the allowed columns', async () => {
    await openProducts();
    const select = byText('.mc-filter', 'Category')?.querySelector('select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Any', 'Lighting', 'Seating', 'Tables']);
    await act(async () => {
      select.value = 'c-3';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(names()).toEqual(['Archived table', 'Round table']);
    await act(async () => {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();

    // Kind is a column but not a sort field: no sort button.
    expect(byText('.mc-table th', 'Kind')?.querySelector('button')).toBeNull();
    const priceHead = byText('.mc-table th', 'Price')!;
    expect(priceHead.getAttribute('aria-sort')).toBe('none');
    await click(priceHead.querySelector('button'));
    await flush();
    expect(opsOf('queryEntries').at(-1)?.input?.sort).toEqual([{ field: 'price', dir: 'asc' }]);
    expect(byText('.mc-table th', 'Price')?.getAttribute('aria-sort')).toBe('ascending');
    expect(names()).toEqual(['Garden chair', 'Blue lamp', 'Bar stool', 'Desk lamp', 'Archived table']);
    await click(byText('.mc-table th', 'Price')?.querySelector('button'));
    expect(byText('.mc-table th', 'Price')?.getAttribute('aria-sort')).toBe('descending');
    expect(names()?.[0]).toBe('Round table');
  });

  it('puts an entry online or offline with one write of the status field', async () => {
    await openProducts();
    const pill = byText('.mc-table tbody tr', 'Desk lamp')!.querySelector<HTMLButtonElement>('.mc-pill')!;
    expect(pill.getAttribute('aria-label')).toBe('Put “Desk lamp” online');
    const revision = memory.rows('products').find((r) => r.id === 'p-2')!.revision;
    await click(pill);
    const call = opsOf('updateEntry').at(-1)!;
    expect(call.input).toMatchObject({ collection: 'products', id: 'p-2', values: { online: true }, baseRevision: revision });
    expect(Object.keys(call.input!.values as object)).toEqual(['online']);
    expect(memory.rows('products').find((r) => r.id === 'p-2')!.values.online).toBe(true);
    expect(byText('.mc-table tbody tr', 'Desk lamp')?.querySelector('.mc-pill')?.textContent).toBe('Online');
    expect($('.mc-toast')?.textContent).toBe('“Desk lamp” is online.');
    // No row was opened by the click.
    expect($('.mc-record-form')).toBeNull();
  });

  it('refuses the status toggle on a row the store protects, without saying it changed', async () => {
    await openProducts();
    await click(byText('.mc-table tbody tr', 'Archived table')!.querySelector('.mc-pill'));
    expect($('.mc-notice')?.textContent).toContain('You are not allowed to change this item. Nothing was saved.');
    expect($('.mc-toast')).toBeNull();
    expect(memory.rows('products').find((r) => r.id === 'p-8')!.values.online).toBe(true);
  });

  it('with per-row rights from the store, a protected row shows a plain pill and a read-only form', async () => {
    permissionHints = true;
    makeRecords();
    await openProducts();
    const pill = byText('.mc-table tbody tr', 'Archived table')!.querySelector('.mc-pill')!;
    expect(pill.tagName).toBe('SPAN');
    expect(byText('.mc-table tbody tr', 'Blue lamp')!.querySelector('.mc-pill')!.tagName).toBe('BUTTON');
    await openRow('Archived table');
    expect($('.mc-record-form .mc-notice')?.textContent).toBe('You can see this item but not change it: it belongs to someone else, or your role does not allow changes.');
    expect($('[data-testid=mc-record-readonly] .mc-lock')?.getAttribute('aria-label')).toBe('Read-only: you can see it but not change it');
    expect((field('Name') as HTMLInputElement).disabled).toBe(true);
    expect($('[data-testid=mc-record-delete]')).toBeNull();
    // Actions the person cannot use are not shown: no Save, the other button goes back.
    expect($('[data-testid=mc-record-save]')).toBeNull();
    expect(byText('.mc-form-actions button', 'Back to the list')).toBeTruthy();
    // The form asked for the rights of this row with the entry itself.
    expect(opsOf('getEntry').at(-1)?.input).toMatchObject({ id: 'p-8', withPermissions: true });
  });
});

describe('record form', () => {
  it('shows one input per field kind, read-only fields disabled and photos as read-only addresses', async () => {
    await openProducts();
    await openRow('Blue lamp');
    expect(title()).toBe('Blue lamp');
    expect(opsOf('getEntry').at(-1)?.input).toMatchObject({ collection: 'products', id: 'p-1' });
    expect((field('Name') as HTMLInputElement).value).toBe('Blue lamp');
    expect(field('Description')?.tagName).toBe('TEXTAREA');
    const price = field('Price') as HTMLInputElement;
    expect([price.type, price.value, price.min, price.step]).toEqual(['number', '49.9', '0', '0.01']);
    expect((field('Stock') as HTMLInputElement).step).toBe('1');
    expect(field('Online')?.getAttribute('role')).toBe('switch');
    expect(field('Online')?.getAttribute('aria-checked')).toBe('true');
    expect([...(field('Kind') as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['None', 'Lamp', 'Chair', 'Table']);
    expect((field('Launch date') as HTMLInputElement).type).toBe('date');
    const updated = field('Last change') as HTMLInputElement;
    expect(updated.type).toBe('datetime-local');
    expect(updated.disabled).toBe(true);
    const cover = field('Cover') as HTMLInputElement;
    expect(cover.readOnly).toBe(true);
    expect(cover.value).toBe('/media/p-1.png');
    expect(byText('.mc-desc', 'cannot be uploaded here yet')).toBeTruthy();
    expect(byText('.mc-picker-value', 'Lighting')).toBeTruthy();
    // Required marker and character counter.
    expect(byText('label.mc-label', 'Name')?.textContent).toContain('*');
    expect(byText('.mc-count', '9 / 40')).toBeTruthy();
    // Nothing changed yet: Save is off.
    expect($<HTMLButtonElement>('[data-testid=mc-record-save]')?.disabled).toBe(true);
  });

  it('saves only the changed fields with the revision it read, then refreshes the list', async () => {
    await openProducts();
    await openRow('Blue lamp');
    const revision = memory.rows('products').find((r) => r.id === 'p-1')!.revision;
    await type(field('Price') as HTMLInputElement, '55.5');
    await click(field('Online'));
    expect(byText('.mc-dirty', 'Unsaved changes')).toBeTruthy();
    const queriesBefore = opsOf('queryEntries').length;
    await click($('[data-testid=mc-record-save]'));
    const call = opsOf('updateEntry').at(-1)!;
    expect(call.input).toEqual({ collection: 'products', id: 'p-1', values: { price: 55.5, online: false }, baseRevision: revision, locale: 'en' });
    expect($('.mc-toast')?.textContent).toBe('Saved.');
    expect(memory.rows('products').find((r) => r.id === 'p-1')!.values).toMatchObject({ price: 55.5, online: false });
    expect($('.mc-dirty')).toBeNull();
    expect(opsOf('queryEntries').length).toBeGreaterThan(queriesBefore);
    await click(byText('button', 'Back to the list'));
    expect(byText('.mc-table tbody tr', 'Blue lamp')?.querySelector('.mc-pill')?.textContent).toBe('Offline');
  });

  it('checks values before sending and shows each problem under its input', async () => {
    await openProducts();
    await openRow('Blue lamp');
    await type(field('Name') as HTMLInputElement, '');
    await type(field('Price') as HTMLInputElement, '-3');
    await type(field('Stock') as HTMLInputElement, '2.5');
    const writes = opsOf('updateEntry').length;
    await click($('[data-testid=mc-record-save]'));
    expect(opsOf('updateEntry').length).toBe(writes);
    expect(errorOf('Name')).toBe('This cannot be empty.');
    expect(errorOf('Price')).toBe('Use 0 or more.');
    expect(errorOf('Stock')).toBe('Use a whole number.');
    expect(field('Price')?.getAttribute('aria-invalid')).toBe('true');
    expect($('.mc-notice-error')?.textContent).toBe('Some fields need a fix. Nothing was saved.');
    // Fixing a field clears its message.
    await type(field('Price') as HTMLInputElement, '10');
    expect(errorOf('Price')).toBeNull();
  });

  it('maps a validation_failed answer of the store to the field', async () => {
    await openProducts();
    await click($('[data-testid=mc-record-new]'));
    await type(field('Name') as HTMLInputElement, 'Blue lamp');
    await click($('[data-testid=mc-record-save]'));
    expect(opsOf('createEntry')).toHaveLength(1);
    expect(errorOf('Name')).toBe('This format is not valid.');
    expect($('.mc-toast')).toBeNull();
    expect(memory.rows('products')).toHaveLength(8);
  });

  it('creates an entry, with a category picked by search and keyboard', async () => {
    await openProducts();
    await click($('[data-testid=mc-record-new]'));
    expect(title()).toBe('New item');
    expect($('[data-testid=mc-record-delete]')).toBeNull();
    await type(field('Name') as HTMLInputElement, 'Wall lamp');
    await type(field('Price') as HTMLInputElement, '64');
    const kind = field('Kind') as HTMLSelectElement;
    await act(async () => {
      kind.value = 'lamp';
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Relation picker: a combobox over queryEntries of the target collection.
    await click(field('Category'));
    const combo = $<HTMLInputElement>('[role=combobox]')!;
    expect($$('[role=option]').map((o) => o.textContent)).toEqual(['Lighting', 'Seating', 'Tables']);
    await type(combo, 'tab');
    await settle();
    expect(opsOf('queryEntries').at(-1)?.input).toMatchObject({ collection: 'categories', search: 'tab' });
    expect($$('[role=option]').map((o) => o.textContent)).toEqual(['Tables']);
    await type(combo, '');
    await settle();
    await key(combo, 'ArrowDown');
    expect(combo.getAttribute('aria-activedescendant')).toBe($$('[role=option]')[1]?.id);
    await key(combo, 'Enter');
    expect($('[role=combobox]')).toBeNull();
    expect(byText('.mc-picker-value', 'Seating')).toBeTruthy();

    await click($('[data-testid=mc-record-save]'));
    const call = opsOf('createEntry').at(-1)!;
    expect(call.input).toEqual({ collection: 'products', values: { 'en.name': 'Wall lamp', price: 64, kind: 'lamp', category: 'c-2' }, locale: 'en' });
    expect($('.mc-toast')?.textContent).toBe('Created.');
    const created = memory.rows('products').find((r) => r.values['en.name'] === 'Wall lamp')!;
    expect(created.values).toMatchObject({ price: 64, kind: 'lamp', category: 'c-2' });
    // The form now edits the new entry.
    expect(title()).toBe('Wall lamp');
    expect(opsOf('getEntry').at(-1)?.input).toMatchObject({ id: created.id });
    expect($('[data-testid=mc-record-delete]')).toBeTruthy();
  });

  it('says when someone else saved first, writes nothing, and reloads on request', async () => {
    await openProducts();
    await openRow('Bar stool');
    // Someone else changes the price meanwhile.
    await memory.update(schema.collections[2] as never, 'p-4', { price: 130 }, { principal: { id: 'other', email: '', name: '', roles: [], access: { write: true, actor: 'human' }, via: 'editor-session' } });
    await type(field('Stock') as HTMLInputElement, '9');
    await click($('[data-testid=mc-record-save]'));
    expect($('.mc-notice')?.textContent).toContain('Someone else changed this item after you opened it. Nothing was saved.');
    expect($('.mc-toast')).toBeNull();
    expect(memory.rows('products').find((r) => r.id === 'p-4')!.values).toMatchObject({ price: 130, stock: 3 });
    await click(byText('.mc-notice button', 'Reload'));
    expect((field('Price') as HTMLInputElement).value).toBe('130');
    expect((field('Stock') as HTMLInputElement).value).toBe('3');
  });

  it('never shows a refused save as saved', async () => {
    await openProducts();
    await openRow('Archived table');
    await type(field('Stock') as HTMLInputElement, '1');
    await click($('[data-testid=mc-record-save]'));
    expect($('.mc-notice-error')?.textContent).toBe('You are not allowed to change this item. Nothing was saved.');
    expect($('.mc-toast')).toBeNull();
    expect(byText('.mc-dirty', 'Unsaved changes')).toBeTruthy();
    expect(memory.rows('products').find((r) => r.id === 'p-8')!.values.stock).toBe(3);
  });

  it('deletes after a confirmation, and cancelling keeps the entry', async () => {
    await openProducts();
    await openRow('Floor lamp');
    await click($('[data-testid=mc-record-delete]'));
    const dialog = $('[role=alertdialog]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Delete “Floor lamp”?');
    expect(document.activeElement?.textContent).toBe('Cancel');
    await key(dialog, 'Escape');
    expect($('[role=alertdialog]')).toBeNull();
    expect(opsOf('deleteEntry')).toHaveLength(0);

    await click($('[data-testid=mc-record-delete]'));
    await click($('[data-testid=mc-dialog-confirm]'));
    expect(opsOf('deleteEntry')[0]?.input).toMatchObject({ collection: 'products', id: 'p-6' });
    expect($('.mc-toast')?.textContent).toBe('Deleted.');
    expect(memory.rows('products').some((r) => r.id === 'p-6')).toBe(false);
    expect($('.mc-record-form')).toBeNull();
    expect(names()).toEqual(['Archived table', 'Bar stool', 'Blue lamp', 'Desk lamp', 'Garden chair']);
    expect($('.mc-records-count')?.textContent).toBe('5 of 7');
  });

  it('asks before leaving a form with unsaved changes', async () => {
    await openProducts();
    await openRow('Blue lamp');
    await type(field('Description') as HTMLTextAreaElement, 'A lamp.');
    await click(byText('button', 'Back to the list'));
    expect($('[role=alertdialog]')?.textContent).toContain('Leave without saving?');
    await click(byText('[role=alertdialog] button', 'Cancel'));
    expect($('.mc-record-form')).toBeTruthy();
    // Switching to another collection asks too.
    await click($('[data-testid=mc-nav-records-categories]'));
    expect($('[role=alertdialog]')).toBeTruthy();
    await click($('[data-testid=mc-dialog-confirm]'));
    expect(title()).toBe('Categories');
    expect(opsOf('updateEntry')).toHaveLength(0);
  });

  it('speaks Italian', async () => {
    await render({ language: 'it' });
    await click($('[data-testid=mc-nav-records-products]'));
    expect(title()).toBe('Prodotti');
    expect(byText('[data-testid=mc-record-new]', 'Nuovo')).toBeTruthy();
    expect(byText('.mc-chip', 'Sedia')).toBeTruthy();
    expect(byText('.mc-table tbody tr', 'Desk lamp')?.querySelector('.mc-pill')?.textContent).toBe('Offline');
  });
});

describe('layout', () => {
  it('fullscreen by default: covers the viewport and stops the page behind from scrolling', async () => {
    await render();
    const root = $('.mc-root')!;
    expect(root.classList.contains('mc-fullscreen')).toBe(true);
    expect(document.documentElement.style.overflow).toBe('hidden');
    expect(ADMIN_CSS).toMatch(/\.mc-fullscreen\{position:fixed;inset:0;z-index:2147483000\}/);
  });

  it('embedded: fills its parent, no fixed positioning, page scroll and URL hash left alone, opens the given collection', async () => {
    window.location.hash = '';
    await render({ layout: 'embedded', collection: 'products' });
    const root = $('.mc-root')!;
    expect(root.classList.contains('mc-embedded')).toBe(true);
    expect(root.classList.contains('mc-fullscreen')).toBe(false);
    expect(root.getAttribute('data-layout')).toBe('embedded');
    expect(document.documentElement.style.overflow).toBe('');
    // The base rule has no fixed positioning or z-index; only .mc-fullscreen does.
    const base = /\.mc-root\{[^}]*\}/.exec(ADMIN_CSS)?.[0] ?? '';
    expect(base).not.toMatch(/position:fixed|z-index/);
    expect(ADMIN_CSS).toMatch(/\.mc-embedded\{position:relative;[^}]*isolation:isolate\}/);
    expect(ADMIN_CSS).toMatch(/\.mc-embedded \.mc-toast-zone\{position:absolute\}/);
    // Opened straight on the record collection, the hash untouched.
    expect(title()).toBe('Products');
    await click(byText('[role=tab]', 'History'));
    expect(window.location.hash).toBe('');
  });
});

describe('selection and bulk changes', () => {
  /** The products collection with a bulk block, a preview link and roles. */
  const bulkSchema = (patch: (c: Record<string, unknown>) => void = () => {}) => {
    const s = structuredClone(schema) as typeof schema;
    const c = s.collections.find((x) => x.key === 'products') as unknown as Record<string, unknown>;
    c.bulk = { status: true, fields: [{ field: 'kind', values: ['chair', 'table'] }, { field: 'category' }], delete: true };
    c.preview = { url: '/shop/{id}' };
    patch(c);
    return s;
  };
  const rowOf = (name: string) => byText('.mc-table tbody tr', name) as HTMLTableRowElement;
  const boxOf = (name: string) => rowOf(name).querySelector<HTMLInputElement>('input.mc-check')!;
  const pageBox = () => $<HTMLInputElement>('[data-testid=mc-select-page]')!;
  const bar = () => $('[data-testid=mc-bulkbar]');
  async function choose(select: HTMLSelectElement | null, value: string) {
    if (!select) throw new Error('select not found');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
  }
  const dialogTitle = () => {
    const d = $('[role=alertdialog]');
    return d ? document.getElementById(d.getAttribute('aria-labelledby')!)?.textContent : null;
  };

  it('a checkbox per row, select every row shown, select none; no bar until something is selected', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    expect(bar()).toBeNull();
    expect($$('.mc-table tbody input.mc-check')).toHaveLength(5);
    expect(boxOf('Blue lamp').getAttribute('aria-label')).toBe('Select “Blue lamp”');
    await click(boxOf('Blue lamp'));
    expect(bar()?.textContent).toContain('1 selected');
    expect(pageBox().indeterminate).toBe(true);
    // Clicking the checkbox never opens the row.
    expect($('.mc-record-form')).toBeNull();
    await click(pageBox());
    expect(bar()?.textContent).toContain('5 selected');
    expect(pageBox().checked).toBe(true);
    await click(byText('[data-testid=mc-bulkbar] button', 'Select none'));
    expect(bar()).toBeNull();
    // Only the declared actions: online/offline, Kind (chair or table only), Category, Delete.
    await click(boxOf('Bar stool'));
    expect($$('[data-testid=mc-bulkbar] button').map((b) => b.textContent)).toEqual(['Select none', 'Put online', 'Take offline', 'Apply', 'Apply', 'Delete']);
    expect($$<HTMLOptionElement>('[data-testid=mc-bulk-field-kind] option').map((o) => o.textContent)).toEqual(['Set Kind…', 'Chair', 'Table']);
    expect($$<HTMLOptionElement>('[data-testid=mc-bulk-field-category] option').map((o) => o.textContent)).toEqual(['Set Category…', 'None', 'Lighting', 'Seating', 'Tables']);
  });

  it('puts the selection offline after a confirmation that states how many; one call with each revision', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    await click(boxOf('Blue lamp'));
    await click(boxOf('Floor lamp'));
    await click($('[data-testid=mc-bulk-offline]'));
    expect(dialogTitle()).toBe('Take 2 items offline?');
    expect($('[role=alertdialog] .mc-dialog-body')?.textContent).toContain('Each item is saved on its own');
    await key($('[role=alertdialog]'), 'Escape');
    expect(opsOf('updateEntries')).toHaveLength(0);
    await click($('[data-testid=mc-bulk-offline]'));
    await click($('[data-testid=mc-dialog-confirm]'));
    const call = opsOf('updateEntries')[0]!.input!;
    const rev = (id: string) => memory.rows('products').find((r) => r.id === id)!.revision;
    expect(call).toMatchObject({ collection: 'products', values: { online: false } });
    expect((call.items as Array<{ id: string }>).map((i) => i.id).sort()).toEqual(['p-1', 'p-6']);
    expect((call.items as Array<{ baseRevision: string }>).every((i) => typeof i.baseRevision === 'string')).toBe(true);
    expect(memory.rows('products').filter((r) => r.values.online === false).map((r) => r.id).sort()).toEqual(['p-1', 'p-2', 'p-6']);
    expect(rev('p-1')).not.toBe((call.items as Array<{ id: string; baseRevision: string }>).find((i) => i.id === 'p-1')!.baseRevision);
    expect($('.mc-toast')?.textContent).toBe('2 items changed.');
    expect(rowOf('Blue lamp').querySelector('.mc-pill')?.textContent).toBe('Offline');
    expect(bar()).toBeNull(); // nothing failed: nothing stays selected
  });

  it('a partial failure lists each row that was not changed, with the reason, and retries only those', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    await click(pageBox()); // Archived table (refused by the store), Bar stool, Blue lamp, Desk lamp, Floor lamp
    // Someone else changes Bar stool after the list was read: its revision in the batch is stale.
    await memory.update(validateProducts(), 'p-4', { stock: 9 }, { principal: { id: 'x', email: '', name: '', roles: [], access: { write: true, actor: 'human' }, via: 'host-session' } });
    await click($('[data-testid=mc-bulk-online]'));
    expect(dialogTitle()).toBe('Put 5 items online?');
    await click($('[data-testid=mc-dialog-confirm]'));
    const report = $('[data-testid=mc-bulk-report]')!;
    expect(report.getAttribute('role')).toBe('alert');
    expect(report.textContent).toContain('3 of 5 done. These were not changed:');
    expect($$('[data-testid=mc-bulk-report] li').map((li) => li.textContent)).toEqual([
      'Archived table: you are not allowed to change it',
      'Bar stool: someone else changed it meanwhile',
    ]);
    expect($('.mc-toast')).toBeNull(); // a partial result is never announced as done
    expect(memory.rows('products').find((r) => r.id === 'p-8')!.values.online).toBe(true); // refused: untouched
    expect(bar()?.textContent).toContain('2 selected'); // the failed ones stay selected
    await click($('[data-testid=mc-bulk-retry]'));
    expect(dialogTitle()).toBe('Put 2 items online?');
    await click($('[data-testid=mc-dialog-confirm]'));
    const retry = opsOf('updateEntries').at(-1)!.input!;
    expect((retry.items as Array<{ id: string }>).map((i) => i.id).sort()).toEqual(['p-4', 'p-8']);
    // The retry carries the fresh revision of Bar stool, so only the store's refusal is left.
    expect($$('[data-testid=mc-bulk-report] li').map((li) => li.textContent)).toEqual(['Archived table: you are not allowed to change it']);
    expect($('[data-testid=mc-bulk-report]')?.textContent).toContain('1 of 2 done.');
  });

  it('sets a select value and reassigns a relation on the selection', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    await click(boxOf('Blue lamp'));
    await click(boxOf('Desk lamp'));
    await choose($('[data-testid=mc-bulk-field-kind]'), 'table');
    await click($('[data-testid=mc-bulk-apply-kind]'));
    expect(dialogTitle()).toBe('Set Kind to “Table” on 2 items?');
    await click($('[data-testid=mc-dialog-confirm]'));
    expect(memory.rows('products').filter((r) => ['p-1', 'p-2'].includes(r.id)).map((r) => r.values.kind)).toEqual(['table', 'table']);
    await click(boxOf('Blue lamp'));
    await choose($('[data-testid=mc-bulk-field-category]'), 'c-3');
    await click($('[data-testid=mc-bulk-apply-category]'));
    expect(dialogTitle()).toBe('Set Category to “Tables” on 1 item?');
    await click($('[data-testid=mc-dialog-confirm]'));
    expect(opsOf('updateEntries').at(-1)?.input).toMatchObject({ values: { category: 'c-3' } });
    expect(memory.rows('products').find((r) => r.id === 'p-1')!.values.category).toBe('c-3');
    expect($('.mc-toast')?.textContent).toBe('1 item changed.');
  });

  it('deletes the selection after a confirmation; refused rows stay and are listed', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    await click(boxOf('Archived table'));
    await click(boxOf('Floor lamp'));
    await click($('[data-testid=mc-bulk-delete]'));
    expect(dialogTitle()).toBe('Delete 2 items?');
    expect($('[data-testid=mc-dialog-confirm]')?.className).toContain('mc-btn-solid-danger');
    await click($('[data-testid=mc-dialog-confirm]'));
    expect(opsOf('deleteEntries')[0]?.input).toMatchObject({ collection: 'products' });
    expect(memory.rows('products').some((r) => r.id === 'p-6')).toBe(false);
    expect(memory.rows('products').some((r) => r.id === 'p-8')).toBe(true);
    expect($$('[data-testid=mc-bulk-report] li').map((li) => li.textContent)).toEqual(['Archived table: you are not allowed to delete it']);
    expect($('[data-testid=mc-bulk-report]')?.textContent).toContain('1 of 2 deleted.');
  });

  it('with per-row rights, rows the person cannot edit show a lock and cannot be selected', async () => {
    serverSchema = bulkSchema();
    permissionHints = true;
    makeRecords();
    await openProducts();
    const locked = rowOf('Archived table');
    expect(locked.getAttribute('data-locked')).toBe('true');
    expect(locked.querySelector('.mc-lock')?.getAttribute('aria-label')).toBe('Read-only: you can see it but not change it');
    expect(boxOf('Archived table').disabled).toBe(true);
    expect(boxOf('Blue lamp').disabled).toBe(false);
    expect(rowOf('Blue lamp').querySelector('.mc-lock')).toBeNull();
    await click(pageBox());
    expect(bar()?.textContent).toContain('4 selected'); // the locked row is left out
    expect(opsOf('queryEntries').filter((c) => c.input?.collection === 'products').every((c) => c.input?.withPermissions === true)).toBe(true);
  });

  it('roles decide the actions: no delete role, no Delete; no write role, no bar and no checkboxes', async () => {
    serverSchema = bulkSchema((c) => (c.roles = { write: ['editor', 'contributor'], delete: ['editor'] }));
    serverRoles = ['contributor'];
    await openProducts();
    await click(boxOf('Blue lamp'));
    expect($('[data-testid=mc-bulk-delete]')).toBeNull();
    expect($('[data-testid=mc-bulk-online]')).toBeTruthy();
    await act(async () => root.unmount());
    root = createRoot(host);
    serverRoles = ['viewer'];
    await openProducts();
    expect($$('.mc-table input.mc-check')).toHaveLength(0);
    expect($('[data-testid=mc-record-new]')).toBeNull();
  });

  it('links each online row to its page on the site; offline rows have no link', async () => {
    serverSchema = bulkSchema();
    await openProducts();
    const link = rowOf('Blue lamp').querySelector<HTMLAnchorElement>('.mc-view-link')!;
    expect(link.getAttribute('href')).toBe('/shop/p-1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.getAttribute('aria-label')).toBe('View “Blue lamp” on the site (opens a new tab)');
    expect(rowOf('Desk lamp').querySelector('.mc-view-link')).toBeNull();
    await openRow('Blue lamp');
    expect($('[data-testid=mc-record-preview]')?.getAttribute('href')).toBe('/shop/p-1');
  });

  it('speaks Italian', async () => {
    serverSchema = bulkSchema();
    await act(async () => root.render(<MostoAdmin language="it" editor={editor} />));
    await flush();
    await click($('[data-testid=mc-nav-records-products]'));
    await click(boxOf('Blue lamp'));
    expect(boxOf('Blue lamp').getAttribute('aria-label')).toBe('Seleziona “Blue lamp”');
    expect(bar()?.textContent).toContain('1 selezionato');
    expect(byText('[data-testid=mc-bulkbar] button', 'Metti online')).toBeTruthy();
    await click($('[data-testid=mc-bulk-delete]'));
    expect(dialogTitle()).toBe('Eliminare 1 elemento?');
    await click($('[data-testid=mc-dialog-confirm]'));
    expect($('.mc-toast')?.textContent).toBe('1 elemento eliminato.');
  });
});

describe('record history in the form', () => {
  const panel = () => $('[data-testid=mc-record-history]');
  const entries = () => $$('[data-testid=mc-history-entry]');
  const rowsOf = (entry: Element) =>
    [...entry.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('th,td')].map((c) => (c.textContent ?? '').trim()));
  const priceInput = () => field('Price') as HTMLInputElement;

  it('shows who changed what and when, newest first; "Use this value" puts the old value in the form, unsaved', async () => {
    await openProducts();
    await openRow('Blue lamp');
    expect(panel()?.querySelector('h2')?.textContent).toBe('History');
    expect(panel()?.textContent).toContain('No changes recorded yet.');
    await type(priceInput(), '55');
    await click($('[data-testid=mc-record-save]'));
    expect(entries()).toHaveLength(1);
    const e = entries()[0]!;
    expect(e.getAttribute('data-op')).toBe('update');
    expect(e.querySelector('.mc-rh-op')?.textContent).toBe('Changed');
    expect(e.querySelector('.mc-rh-who')?.textContent).toBe('anna@example.com');
    expect(e.querySelector('time')?.textContent).toBe('just now');
    expect(e.querySelector('time')?.getAttribute('title')).toMatch(/\d{4}/);
    expect(rowsOf(e)).toEqual([['Price', '49.9', '55', 'Use this value']]);
    expect(e.querySelector('[data-testid=mc-history-ai]')).toBeNull();
    expect(e.querySelector('[data-testid=mc-history-batch]')).toBeNull();

    await click(e.querySelector('[data-testid=mc-history-use]'));
    expect(priceInput().value).toBe('49.9');
    expect(document.activeElement).toBe(priceInput());
    expect($('.mc-dirty')?.textContent).toBe('Unsaved changes');
    expect($('.mc-toast')?.textContent).toBe('Price: the earlier value is in the form. Check it, then Save.');
    // Nothing was written: the person reviews, then saves.
    expect(opsOf('updateEntry')).toHaveLength(1);
    expect(entries()[0]!.querySelector('.mc-rh-use')?.textContent).toBe('In the form');
    await click($('[data-testid=mc-record-save]'));
    expect(opsOf('updateEntry')).toHaveLength(2);
    expect(entries().map((x) => rowsOf(x)[0]?.slice(1, 3))).toEqual([
      ['55', '49.9'],
      ['49.9', '55'],
    ]);
  });

  it('an AI change carries a badge with the person it acted for; relation values show titles', async () => {
    const ctx = { principal: { id: 'k-1', email: '', name: 'Assistant', roles: [], via: 'key' as const, access: { write: true, actor: 'ai' as const }, onBehalfOf: 'anna@example.com' } };
    const products = schema.collections.find((c) => c.key === 'products') as unknown as Parameters<RecordAdapter['update']>[0];
    await memory.update(products, 'p-4', { category: 'c-3', stock: 9 }, ctx);
    await openProducts();
    await openRow('Bar stool');
    const e = entries()[0]!;
    expect(e.querySelector('[data-testid=mc-history-ai]')?.textContent).toBe('AI on behalf of anna@example.com');
    expect(e.querySelector('.mc-rh-who')?.textContent).toBe('Assistant');
    expect(rowsOf(e)).toEqual([
      ['Category', 'Seating', 'Tables', 'Use this value'],
      ['Stock', '3', '9', 'Use this value'],
    ]);
  });

  it('a bulk change says how many other records changed with it', async () => {
    const s = structuredClone(schema) as typeof schema;
    (s.collections.find((x) => x.key === 'products') as unknown as Record<string, unknown>).bulk = { status: true };
    serverSchema = s;
    await openProducts();
    for (const name of ['Blue lamp', 'Floor lamp', 'Bar stool']) await click(byText('.mc-table tbody tr', name)?.querySelector('input.mc-check'));
    await click($('[data-testid=mc-bulk-offline]'));
    await click($('[data-testid=mc-dialog-confirm]'));
    await openRow('Floor lamp');
    const e = entries()[0]!;
    expect(e.querySelector('[data-testid=mc-history-batch]')?.textContent).toBe('Changed together with 2 other records');
    expect(rowsOf(e)).toEqual([['Online', 'Yes', 'No', 'Use this value']]);
  });

  it('a row the person cannot edit still shows its history, without "Use this value"', async () => {
    permissionHints = true;
    makeRecords();
    await openProducts();
    await click($('[data-testid=mc-load-more]'));
    await openRow('Archived table');
    expect($('[data-testid=mc-record-readonly]')).toBeTruthy();
    const e = entries()[0]!;
    expect(e.querySelector('.mc-rh-who')?.textContent).toBe('maria@example.com');
    expect(rowsOf(e)).toEqual([['Price', '120', '99']]);
    expect($('[data-testid=mc-history-use]')).toBeNull();
  });

  it('error, retry, load more, photo-less create entries and Italian', async () => {
    const inner = records.history!;
    let fail = true;
    records.history = async (c, id, ctx) => {
      if (fail) throw new CmsError('internal', 'down');
      return inner(c, id, { ...ctx, limit: 1 });
    };
    await openProducts();
    await openRow('Desk lamp');
    expect(panel()?.querySelector('.mc-notice-error')).toBeTruthy();
    fail = false;
    await type(priceInput(), '90');
    await click($('[data-testid=mc-record-save]'));
    await type(priceInput(), '91');
    await click($('[data-testid=mc-record-save]'));
    expect(entries()).toHaveLength(1);
    await click($('[data-testid=mc-history-more]'));
    expect(entries()).toHaveLength(2);
    expect($('[data-testid=mc-history-more]')).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<MostoAdmin language="it" editor={editor} />));
    await flush();
    await click($('[data-testid=mc-nav-records-products]'));
    await openRow('Desk lamp');
    expect(panel()?.querySelector('h2')?.textContent).toBe('Cronologia');
    expect(entries()[0]?.querySelector('.mc-rh-op')?.textContent).toBe('Modificato');
    expect(entries()[0]?.querySelector('[data-testid=mc-history-use]')?.textContent).toBe('Usa questo valore');
    expect($('[data-testid=mc-history-more]')?.textContent).toBe('Carica altre');
  });

  it('no panel when the store keeps no history; the styles stack the table on a phone', async () => {
    const { history: _h, hasHistory: _hh, ...rest } = records;
    records = rest as RecordAdapter;
    await openProducts();
    await openRow('Blue lamp');
    expect(panel()).toBeNull();
    expect(opsOf('entryHistory')).toHaveLength(0);
    expect(ADMIN_CSS).toMatch(/\.mc-rh-table td\[data-label\]::before\{content:attr\(data-label\)/);
  });
});

function validateProducts() {
  return schema.collections.find((c) => c.key === 'products') as unknown as Parameters<RecordAdapter['update']>[0];
}

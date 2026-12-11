/**
 * A small fake catalogue for record-collection tests: products (records) that
 * point to suppliers (records), next to a page-copy file collection. Fake data only.
 */
import {
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  defineSchema,
  type Access,
  type MostoCmsSchema,
  type Principal,
  type RecordWriteEvent,
  type Values,
} from '../../src/index.js';

export const recordsSchema = defineSchema({
  version: 2,
  locales: ['en', 'it'],
  collections: [
    {
      key: 'pages',
      file: 'content/pages.json',
      idField: 'id',
      type: 'single',
      label: 'Page copy',
      fields: [{ path: 'en.hero.title', kind: 'text', label: 'Hero title', maxLength: 60 }],
    },
    {
      key: 'suppliers',
      storage: 'records',
      label: 'Suppliers',
      titleField: 'name',
      fields: [{ path: 'name', kind: 'text', label: 'Name', required: true }],
    },
    {
      key: 'products',
      storage: 'records',
      label: { en: 'Products', it: 'Prodotti' },
      titleField: '{locale}.name',
      fields: [
        { path: 'en.name', kind: 'text', label: 'Name (EN)', required: true, maxLength: 40 },
        { path: 'it.name', kind: 'text', label: 'Name (IT)' },
        { path: 'description', kind: 'multiline', label: 'Description' },
        { path: 'price', kind: 'number', label: 'Price', min: 0, step: 0.5 },
        { path: 'pieces', kind: 'number', label: 'Pieces per box', integer: true, min: 1, max: 20 },
        { path: 'giftWrap', kind: 'boolean', label: 'Gift wrap' },
        {
          path: 'state',
          kind: 'select',
          label: 'State',
          options: [
            { value: 'available', label: 'Available' },
            { value: 'reserved', label: 'Reserved' },
            { value: 'sold', label: 'Sold' },
          ],
        },
        { path: 'launchedOn', kind: 'date', label: 'Launched on' },
        { path: 'supplier', kind: 'relation', label: 'Supplier', target: 'suppliers' },
        { path: 'online', kind: 'boolean', label: 'Online' },
        { path: 'internalCode', kind: 'text', label: 'Internal code', ai: { locked: true } },
        { path: 'updatedAt', kind: 'date', label: 'Updated', time: true, readOnly: true },
        { path: 'cover', kind: 'image', label: 'Cover' },
      ],
      list: {
        columns: ['cover', 'en.name', 'state', 'price', 'online'],
        search: ['en.name', 'description'],
        filters: [
          { field: 'state', op: 'in' },
          { field: 'online', op: 'eq' },
          { field: 'price', op: 'range' },
          { field: 'supplier', op: 'eq' },
        ],
        sort: { fields: ['price', 'en.name', 'updatedAt'], default: { field: 'updatedAt', dir: 'desc' } },
        pageSize: 2,
      },
      status: { field: 'online', published: true, draft: false },
      roles: { read: ['editor', 'contributor'], write: ['editor', 'contributor'], delete: ['editor'] },
      rowRights: true,
      bulk: { status: true, fields: [{ field: 'state', values: ['reserved', 'sold'] }, { field: 'supplier' }], delete: true },
      preview: { url: '/shop/{id}' },
    },
  ],
}) satisfies MostoCmsSchema;

export const productRows: Array<{ id: string; values: Values }> = [
  { id: 'p1', values: { 'en.name': 'Blue lamp', 'it.name': 'Lampada blu', price: 250, pieces: 4, state: 'available', supplier: 's1', online: true, updatedAt: '2026-01-03T10:00:00Z', internalCode: 'X1', secretColumn: 'never leaves the core' } },
  { id: 'p2', values: { 'en.name': 'Red chair', price: 180, pieces: 2, state: 'reserved', supplier: 's2', online: true, updatedAt: '2026-01-02T10:00:00Z' } },
  { id: 'p3', values: { 'en.name': 'Green sofa', price: 900, pieces: 8, state: 'available', supplier: 's1', online: false, updatedAt: '2026-01-01T10:00:00Z' } },
];

export const pagesFile = { 'content/pages.json': JSON.stringify({ id: 'home', en: { hero: { title: 'Welcome' } } }, null, 2) + '\n' };

export const editor: Principal = {
  id: 'u-editor',
  email: 'editor@example.test',
  name: 'Editor',
  roles: ['editor'],
  access: { write: true, actor: 'human' },
  via: 'host-session',
};

export const contributor: Principal = { ...editor, id: 'u-contributor', email: 'contributor@example.test', name: 'Contributor', roles: ['contributor'] };

/** A Cms over the fake catalogue. Rows supplied by `s2` are read-only for contributors (like a row-level policy). */
export function recordsSetup(opts: { principal?: Principal; access?: Access; protocol?: 'mosto-cms/1' | 'mosto-cms/2'; revalidate?: (e: RecordWriteEvent) => void | Promise<void> } = {}) {
  const records = createMemoryRecordAdapter({
    rows: { products: productRows, suppliers: [{ id: 's1', values: { name: 'Acme' } }, { id: 's2', values: { name: 'Globex' } }] },
    canWrite: (_c, row, ctx) => ctx.principal.roles.includes('editor') || row.values.supplier !== 's2',
  });
  const events: RecordWriteEvent[] = [];
  const principal = opts.principal ?? editor;
  const cms = createCms({
    schema: recordsSchema,
    adapter: createMemoryAdapter(pagesFile),
    protocol: opts.protocol ?? 'mosto-cms/2',
    records,
    principal,
    access: opts.access ?? principal.access,
    revalidate: opts.revalidate ?? ((e) => void events.push(e)),
  });
  return { cms, records, events };
}

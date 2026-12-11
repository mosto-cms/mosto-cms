import { defineSchema, type Ctx, type MostoCmsSchema, type Principal, type RecordCollectionDef } from '@mosto-cms/core';
import { createSupabaseRecordAdapter, type SupabaseRecordAdapterOptions } from '../src/index.js';
import { createFakeSupabase, type FakeRow, type FakeTableDef } from '../src/testing/index.js';

// A small fake shop: products (with a supplier relation) and suppliers. Fake data only.
export const shopSchema = defineSchema({
  version: 2,
  locales: ['en'],
  collections: [
    { key: 'home', file: 'content/home.json', idField: 'id', type: 'single', label: 'Home', fields: [{ path: 'title', kind: 'text', label: 'Title' }] },
    {
      key: 'products',
      storage: 'records',
      label: 'Products',
      titleField: 'name',
      fields: [
        { path: 'name', kind: 'text', label: 'Name', required: true },
        { path: 'sku', kind: 'text', label: 'SKU' },
        { path: 'notes', kind: 'multiline', label: 'Notes' },
        { path: 'price', kind: 'number', label: 'Price', min: 0 },
        { path: 'rank', kind: 'number', label: 'Rank', integer: true },
        { path: 'live', kind: 'boolean', label: 'Live' },
        { path: 'state', kind: 'select', label: 'State', options: [{ value: 'draft', label: 'Draft' }, { value: 'live', label: 'Live' }] },
        { path: 'launchedOn', kind: 'date', label: 'Launch' },
        { path: 'supplier', kind: 'relation', label: 'Supplier', target: 'suppliers' },
        { path: 'tags', kind: 'list', label: 'Tags' },
        { path: 'updatedAt', kind: 'date', time: true, label: 'Updated', readOnly: true },
      ],
      list: {
        search: ['name', 'notes'],
        filters: [
          { field: 'sku', op: 'eq' },
          { field: 'sku', op: 'in' },
          { field: 'price', op: 'range' },
          { field: 'live', op: 'eq' },
          { field: 'state', op: 'in' },
          { field: 'launchedOn', op: 'range' },
          { field: 'supplier', op: 'eq' },
        ],
        sort: { fields: ['name', 'price', 'rank', 'launchedOn', 'live'], default: { field: 'name', dir: 'asc' } },
      },
      status: { field: 'live', published: true, draft: false },
    },
    {
      key: 'suppliers',
      storage: 'records',
      label: 'Suppliers',
      titleField: 'name',
      fields: [{ path: 'name', kind: 'text', label: 'Name', required: true }],
      list: { search: ['name'], sort: { fields: ['name'], default: { field: 'name', dir: 'asc' } } },
    },
  ],
}) satisfies MostoCmsSchema;

export const products = shopSchema.collections[1] as RecordCollectionDef;
export const suppliers = shopSchema.collections[2] as RecordCollectionDef;

export const principal = (id = 'user-1', roles = ['editor']): Principal => ({
  id,
  email: `${id}@example.test`,
  name: id,
  roles,
  access: { write: true, actor: 'human' },
  via: 'host-session',
});
export const ctxOf = (id = 'user-1', roles = ['editor']): Ctx => ({ principal: principal(id, roles) });

export const productColumns: FakeTableDef['columns'] = {
  id: { type: 'uuid' },
  store_id: { type: 'text', notNull: true },
  name: { type: 'text', notNull: true },
  sku: { type: 'text', unique: true },
  notes: { type: 'text' },
  price: { type: 'numeric' },
  rank: { type: 'int' },
  is_live: { type: 'bool' },
  state: { type: 'text' },
  launched_on: { type: 'date' },
  supplier_id: { type: 'uuid' },
  tags: { type: 'text[]' },
  owner_id: { type: 'text' },
  updated_at: { type: 'timestamptz', notNull: true },
};

export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** Products of store "s1" (and one of store "s2"); RLS: everyone reads, only the owner (or an "editor") writes. */
export function shopDb(rows: FakeRow[] = [], extra: Partial<FakeTableDef> = {}) {
  const mayWrite = (row: FakeRow, auth: { sub?: string; app_roles?: unknown }) =>
    ((auth.app_roles as string[]) ?? []).includes('editor') || row.owner_id === auth.sub;
  return createFakeSupabase({
    tables: {
      products: {
        columns: productColumns,
        touch: 'updated_at',
        rls: { select: () => true, insert: mayWrite, update: mayWrite, delete: mayWrite },
        rows: rows.map((r) => ({ store_id: 's1', ...r })),
        ...extra,
      },
      suppliers: {
        columns: { id: { type: 'uuid' }, store_id: { type: 'text' }, name: { type: 'text' }, updated_at: { type: 'timestamptz' } },
        touch: 'updated_at',
        rls: { select: () => true },
        rows: [
          { id: uuid(901), store_id: 's1', name: 'Acme' },
          { id: uuid(902), store_id: 's1', name: 'Bolt & Co' },
          { id: uuid(903), store_id: 's2', name: 'Elsewhere' },
        ],
      },
    },
  });
}

export const productMapping = {
  table: 'products',
  scope: () => ({ store_id: 's1' }),
  columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
};

export function shopAdapter(db: ReturnType<typeof shopDb>, extra: Partial<SupabaseRecordAdapterOptions> = {}) {
  const errors: Array<{ error: unknown; info: unknown }> = [];
  const adapter = createSupabaseRecordAdapter({
    schema: shopSchema,
    collections: {
      products: productMapping,
      suppliers: { table: 'suppliers', scope: () => ({ store_id: 's1' }) },
    },
    client: (ctx) => db.client({ role: 'authenticated', sub: ctx.principal.id, app_roles: ctx.principal.roles }),
    onError: (error, info) => errors.push({ error, info }),
    ...extra,
  });
  return { adapter, errors };
}

/** Every page of a query, following `next`. */
export async function allPages(
  adapter: ReturnType<typeof shopAdapter>['adapter'],
  q: Partial<Parameters<ReturnType<typeof shopAdapter>['adapter']['query']>[1]>,
  between?: (page: number) => void | Promise<void>,
  ctx: Ctx = ctxOf(),
) {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = await adapter.query(products, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 3, ...q, ...(cursor ? { cursor } : {}) }, ctx);
    seen.push(...res.entries.map((e) => e.id));
    if (!res.next) return seen;
    cursor = res.next;
    await between?.(page);
  }
  throw new Error('too many pages');
}

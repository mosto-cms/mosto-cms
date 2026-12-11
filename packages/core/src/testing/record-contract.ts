/**
 * The record adapter contract: one test suite every `RecordAdapter` must pass.
 *
 * Framework-agnostic: `recordAdapterContract(setup)` returns plain cases
 * (`{ name, run }`, `run` throws on failure); `runRecordAdapterContract`
 * registers them with your test runner's `it` (vitest, node:test, jest…):
 *
 *   import { describe, it } from 'vitest';
 *   import { runRecordAdapterContract } from '@mosto-cms/core/testing';
 *   runRecordAdapterContract(async (fixture) => ({ adapter: await myAdapter(fixture) }), { describe, it });
 *
 * `setup` runs once per case with a fresh copy of the fixture: load
 * `fixture.rows` into your store (one table for the `items` collection, ids
 * as given), and enforce the fixture's access rule in the STORE itself (for a
 * database: row-level security), because the contract checks that the adapter
 * reports what the store refuses:
 *
 *   - role `editor` reads, creates, updates and deletes every row;
 *   - role `contributor` reads every row, but creates, updates and deletes only
 *     rows whose `owner` equals the contributor's principal id.
 *
 * If the adapter has `permissions`, it must report that same rule per row
 * (the cases check it). Bulk changes run through the core (`updateEntries`,
 * `deleteEntries`) and must give one honest result per row.
 *
 * Fixture data is fake. Nothing here talks to a network.
 */
import { CmsError, type CmsErrorCode } from '../errors.js';
import { createCms } from '../cms.js';
import { createMemoryAdapter } from '../memory.js';
import type { BulkItemResult, Ctx, Principal, Query, RecordAdapter, RecordEntry, RecordWriteEvent, Values } from '../records.js';
import { defineSchema, type MostoCmsSchema, type RecordCollectionDef } from '../schema.js';

export type RecordContractFixture = {
  schema: MostoCmsSchema;
  /** The collection under test (`items`). */
  collection: RecordCollectionDef;
  /** Rows to load into the store before each case. */
  rows: Array<{ id: string; values: Values }>;
  /** Rows of the relation target (`people`), for stores that enforce the foreign key. */
  people: Array<{ id: string; values: Values }>;
  principals: { editor: Principal; contributor: Principal };
};

export type RecordContractSubject = {
  adapter: RecordAdapter;
  /** The context of a call made by `principal`. Default `{ principal }`. */
  ctxFor?(principal: Principal): Ctx;
  /** Runs after the case (drop tables, close clients). */
  teardown?(): void | Promise<void>;
  /** The request a core call carries for `principal`, if your adapter reads it (`ctx.request`). */
  requestFor?(principal: Principal): Request;
};

export type RecordContractSetup = (fixture: RecordContractFixture) => RecordContractSubject | Promise<RecordContractSubject>;

export type RecordContractCase = { name: string; run: () => Promise<void> };

/* ------------------------------- fixture ------------------------------- */

const contractSchema = defineSchema({
  version: 2,
  locales: ['en'],
  collections: [
    {
      key: 'people',
      storage: 'records',
      label: 'People',
      titleField: 'name',
      fields: [{ path: 'name', kind: 'text', label: 'Name', required: true }],
    },
    {
      key: 'items',
      storage: 'records',
      label: 'Items',
      titleField: 'title',
      fields: [
        { path: 'title', kind: 'text', label: 'Title', required: true, maxLength: 80 },
        {
          path: 'category',
          kind: 'select',
          label: 'Category',
          required: true,
          options: [
            { value: 'tools', label: 'Tools' },
            { value: 'books', label: 'Books' },
            { value: 'games', label: 'Games' },
          ],
        },
        { path: 'price', kind: 'number', label: 'Price', min: 0, max: 100000, step: 0.01 },
        { path: 'stock', kind: 'number', label: 'Stock', integer: true, min: 0 },
        { path: 'featured', kind: 'boolean', label: 'Featured' },
        { path: 'releasedOn', kind: 'date', label: 'Released on' },
        { path: 'owner', kind: 'relation', label: 'Owner', target: 'people' },
        { path: 'published', kind: 'boolean', label: 'Online' },
        { path: 'notes', kind: 'multiline', label: 'Notes' },
      ],
      list: {
        columns: ['title', 'category', 'price', 'published'],
        search: ['title', 'notes'],
        filters: [
          { field: 'category', op: 'eq' },
          { field: 'category', op: 'in' },
          { field: 'price', op: 'gte' },
          { field: 'price', op: 'lte' },
          { field: 'price', op: 'range' },
          { field: 'published', op: 'eq' },
          { field: 'releasedOn', op: 'range' },
          { field: 'owner', op: 'eq' },
        ],
        sort: { fields: ['title', 'price', 'releasedOn', 'stock'], default: { field: 'title', dir: 'asc' } },
        pageSize: 25,
      },
      status: { field: 'published', published: true, draft: false },
      roles: { read: ['editor', 'contributor'], write: ['editor', 'contributor'], delete: ['editor', 'contributor'] },
      rowRights: true,
      bulk: { status: true, fields: [{ field: 'category' }, { field: 'owner' }], delete: true },
    },
  ],
}) satisfies MostoCmsSchema;

const ITEM_ROWS: Array<{ id: string; values: Values }> = [
  { id: 'item-01', values: { title: 'Anvil', category: 'tools', price: 120.5, stock: 3, featured: false, releasedOn: '2024-02-10', owner: 'contributor-1', published: true, notes: 'Heavy and loud' } },
  { id: 'item-02', values: { title: 'Board game night', category: 'games', price: 35, stock: 12, featured: true, releasedOn: '2025-06-01', owner: 'contributor-2', published: true, notes: 'Four players' } },
  { id: 'item-03', values: { title: 'Cookbook', category: 'books', price: 22.9, stock: 40, featured: false, releasedOn: '2023-11-20', owner: 'contributor-1', published: false, notes: 'Pasta and soups' } },
  { id: 'item-04', values: { title: 'Drill', category: 'tools', price: 89.99, stock: 7, featured: true, releasedOn: '2025-01-15', owner: 'contributor-2', published: true, notes: 'Cordless' } },
  { id: 'item-05', values: { title: 'Encyclopedia', category: 'books', price: 310, stock: 1, featured: false, releasedOn: '2022-09-05', owner: 'contributor-2', published: false, notes: 'Twelve volumes' } },
  { id: 'item-06', values: { title: 'Frisbee', category: 'games', price: 9.5, stock: 55, featured: false, releasedOn: '2025-08-30', owner: 'contributor-1', published: true, notes: 'Bright orange' } },
  { id: 'item-07', values: { title: 'Garden hose', category: 'tools', price: 41.25, stock: 9, featured: false, releasedOn: '2024-04-18', owner: 'contributor-1', published: true, notes: 'Twenty meters' } },
  { id: 'item-08', values: { title: 'Haiku collection', category: 'books', price: 15, stock: 21, featured: true, releasedOn: '2024-12-01', owner: 'contributor-2', published: true, notes: 'Short poems' } },
];

const PEOPLE_ROWS: Array<{ id: string; values: Values }> = [
  { id: 'contributor-1', values: { name: 'Contributor One' } },
  { id: 'contributor-2', values: { name: 'Contributor Two' } },
  { id: 'editor-1', values: { name: 'Editor One' } },
];

/** A fresh copy of the contract fixture (fake data). */
export function recordContractFixture(): RecordContractFixture {
  const schema = structuredClone(contractSchema) as MostoCmsSchema;
  return {
    schema,
    collection: schema.collections.find((c) => c.key === 'items') as RecordCollectionDef,
    rows: structuredClone(ITEM_ROWS),
    people: structuredClone(PEOPLE_ROWS),
    principals: {
      editor: {
        id: 'editor-1',
        email: 'editor@example.test',
        name: 'Editor One',
        roles: ['editor'],
        access: { write: true, actor: 'human' },
        via: 'host-session',
      },
      contributor: {
        id: 'contributor-1',
        email: 'contributor@example.test',
        name: 'Contributor One',
        roles: ['contributor'],
        access: { write: true, actor: 'human' },
        via: 'host-session',
      },
    },
  };
}

/** The fixture's access rule, for stores that implement it in code (like the memory adapter). */
export function contractCanWrite(row: { values: Values }, ctx: Ctx): boolean {
  if (ctx.principal.roles.includes('editor')) return true;
  return ctx.principal.roles.includes('contributor') && row.values.owner === ctx.principal.id;
}

/* ------------------------------ assertions ------------------------------ */

function fail(msg: string): never {
  throw new Error(`record adapter contract: ${msg}`);
}

function eq(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function ok(cond: unknown, what: string): void {
  if (!cond) fail(what);
}

async function rejects(p: Promise<unknown>, code: CmsErrorCode, what: string): Promise<CmsError> {
  try {
    await p;
  } catch (err) {
    if (!(err instanceof CmsError)) fail(`${what}: expected CmsError "${code}", got ${String(err)}`);
    if (err.code !== code) fail(`${what}: expected "${code}", got "${err.code}" (${err.message})`);
    return err;
  }
  return fail(`${what}: expected "${code}", but it resolved (a refused write must never look saved)`);
}

const ids = (entries: RecordEntry[]) => entries.map((e) => e.id);

/** Every value the store returns for a row, compared on the fixture's declared fields. */
function sameValues(entry: RecordEntry | null, expected: Values, what: string): void {
  ok(entry, `${what}: entry missing`);
  for (const [k, v] of Object.entries(expected)) eq((entry as RecordEntry).values[k] ?? null, v, `${what}: ${k}`);
}

/* -------------------------------- cases -------------------------------- */

/** The contract as plain cases. */
export function recordAdapterContract(setup: RecordContractSetup): RecordContractCase[] {
  const cases: Array<[string, (t: Harness) => Promise<void>]> = [];
  const test = (name: string, fn: (t: Harness) => Promise<void>) => cases.push([name, fn]);

  type Harness = {
    /** The request a core call carries for `principal` (setups whose adapter reads the request). */
    request?: (principal: Principal) => Request;
    fx: RecordContractFixture;
    a: RecordAdapter;
    c: RecordCollectionDef;
    m: Ctx;
    ag: Ctx;
    q(partial?: Partial<Query>, ctx?: Ctx): ReturnType<RecordAdapter['query']>;
    all(partial?: Partial<Query>): Promise<RecordEntry[]>;
    row(id: string): Promise<RecordEntry | null>;
  };

  /* query */
  test('query: returns readable rows with id, values and a revision, sorted, paged', async (t) => {
    const res = await t.q({ sort: [{ field: 'title', dir: 'asc' }] });
    eq(ids(res.entries), t.fx.rows.map((r) => r.id), 'ids sorted by title');
    ok(res.next === undefined, 'no next page when everything fits');
    for (const e of res.entries) {
      ok(typeof e.revision === 'string' && e.revision.length > 0, `revision of ${e.id}`);
      sameValues(e, (t.fx.rows.find((r) => r.id === e.id) as { values: Values }).values, `values of ${e.id}`);
    }
  });

  test('query: search is a case-insensitive "contains" over the search fields', async (t) => {
    eq(ids((await t.q({ search: 'BOARD' })).entries), ['item-02'], 'title match');
    eq(ids((await t.q({ search: 'soup' })).entries), ['item-03'], 'notes match');
    eq(ids((await t.q({ search: 'nothing-matches-this' })).entries), [], 'no match');
  });

  test('query: filters eq, in, gte, lte, range (AND)', async (t) => {
    const sort = [{ field: 'title', dir: 'asc' as const }];
    eq(ids((await t.q({ sort, filters: [{ field: 'category', op: 'eq', value: 'books' }] })).entries), ['item-03', 'item-05', 'item-08'], 'eq');
    eq(ids((await t.q({ sort, filters: [{ field: 'category', op: 'in', value: ['games', 'books'] }] })).entries), ['item-02', 'item-03', 'item-05', 'item-06', 'item-08'], 'in');
    eq(ids((await t.q({ sort, filters: [{ field: 'price', op: 'gte', value: 89.99 }] })).entries), ['item-01', 'item-04', 'item-05'], 'gte inclusive');
    eq(ids((await t.q({ sort, filters: [{ field: 'price', op: 'lte', value: 15 }] })).entries), ['item-06', 'item-08'], 'lte inclusive');
    eq(ids((await t.q({ sort, filters: [{ field: 'price', op: 'range', value: { min: 22.9, max: 41.25 } }] })).entries), ['item-02', 'item-03', 'item-07'], 'range inclusive');
    eq(ids((await t.q({ sort, filters: [{ field: 'price', op: 'range', value: { min: 300 } }] })).entries), ['item-05'], 'range open max');
    eq(ids((await t.q({ sort, filters: [{ field: 'published', op: 'eq', value: false }] })).entries), ['item-03', 'item-05'], 'boolean eq');
    eq(ids((await t.q({ sort, filters: [{ field: 'releasedOn', op: 'range', value: { min: '2025-01-01', max: '2025-12-31' } }] })).entries), ['item-02', 'item-04', 'item-06'], 'date range');
    eq(
      ids((await t.q({ sort, filters: [{ field: 'category', op: 'eq', value: 'tools' }, { field: 'owner', op: 'eq', value: 'contributor-1' }] })).entries),
      ['item-01', 'item-07'],
      'two filters AND',
    );
  });

  test('query: sort asc and desc on numbers and dates', async (t) => {
    eq(ids((await t.q({ sort: [{ field: 'price', dir: 'asc' }] })).entries), ['item-06', 'item-08', 'item-03', 'item-02', 'item-07', 'item-04', 'item-01', 'item-05'], 'price asc');
    eq(ids((await t.q({ sort: [{ field: 'price', dir: 'desc' }] })).entries), ['item-05', 'item-01', 'item-04', 'item-07', 'item-02', 'item-03', 'item-08', 'item-06'], 'price desc');
    eq(ids((await t.q({ sort: [{ field: 'releasedOn', dir: 'desc' }], limit: 2 })).entries), ['item-06', 'item-02'], 'date desc');
  });

  test('query: cursor pagination visits every match once, in order', async (t) => {
    const want = ['item-06', 'item-08', 'item-03', 'item-02', 'item-07', 'item-04'];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await t.q({
        sort: [{ field: 'price', dir: 'asc' }],
        filters: [{ field: 'price', op: 'lte', value: 100 }],
        limit: 4,
        ...(cursor ? { cursor } : {}),
      });
      ok(res.entries.length <= 4, 'page size respected');
      seen.push(...ids(res.entries));
      if (!res.next) break;
      ok(typeof res.next === 'string', 'next is a string');
      cursor = res.next;
    }
    eq(seen, want, 'all pages');
  });

  test('query: total, when given, counts every match', async (t) => {
    const res = await t.q({ filters: [{ field: 'category', op: 'eq', value: 'tools' }], limit: 1, withTotal: true });
    eq(res.entries.length, 1, 'one per page');
    if (res.total !== undefined) eq(res.total, 3, 'total');
  });

  /* get */
  test('get: an entry with its revision; null for an unknown id', async (t) => {
    const e = await t.a.get(t.c, 'item-04', t.m);
    sameValues(e, (t.fx.rows[3] as { values: Values }).values, 'item-04');
    ok(typeof e?.revision === 'string' && e.revision.length > 0, 'revision');
    eq(await t.a.get(t.c, 'item-404', t.m), null, 'unknown id');
  });

  /* create */
  test('create: returns a new id and revision; the row is readable and listed', async (t) => {
    const values: Values = { title: 'Ice skates', category: 'games', price: 64, stock: 2, featured: false, releasedOn: '2025-10-10', owner: 'editor-1', published: false, notes: null };
    const res = await t.a.create(t.c, values, t.m);
    ok(typeof res.id === 'string' && res.id.length > 0, 'id');
    ok(typeof res.revision === 'string' && res.revision.length > 0, 'revision');
    sameValues(await t.row(res.id), values, 'created row');
    ok(ids(await t.all()).includes(res.id), 'listed');
  });

  test('create: refused by the store → forbidden, nothing inserted', async (t) => {
    const before = (await t.all()).length;
    await rejects(t.a.create(t.c, { title: 'Not mine', category: 'tools', owner: 'contributor-2' }, t.ag), 'forbidden', 'contributor creates for someone else');
    eq((await t.all()).length, before, 'row count unchanged');
  });

  /* update */
  test('update: partial, moves the revision, leaves other fields alone', async (t) => {
    const before = (await t.row('item-02')) as RecordEntry;
    const res = await t.a.update(t.c, 'item-02', { price: 39.5, published: false }, { ...t.m, baseRevision: before.revision });
    ok(typeof res.revision === 'string' && res.revision.length > 0, 'revision');
    ok(res.revision !== before.revision, 'revision moved');
    const after = await t.row('item-02');
    sameValues(after, { ...before.values, price: 39.5, published: false }, 'updated row');
    eq(after?.revision, res.revision, 'get returns the new revision');
  });

  test('update: null clears an optional field', async (t) => {
    await t.a.update(t.c, 'item-01', { notes: null }, t.m);
    eq((await t.row('item-01'))?.values.notes ?? null, null, 'cleared');
  });

  test('update: a stale baseRevision → conflict, row unchanged', async (t) => {
    const first = (await t.row('item-03')) as RecordEntry;
    await t.a.update(t.c, 'item-03', { stock: 41 }, { ...t.m, baseRevision: first.revision });
    await rejects(t.a.update(t.c, 'item-03', { stock: 99 }, { ...t.m, baseRevision: first.revision }), 'conflict', 'stale revision');
    eq((await t.row('item-03'))?.values.stock, 41, 'second write not applied');
  });

  test('update: without baseRevision the last write wins', async (t) => {
    await t.a.update(t.c, 'item-07', { stock: 10 }, t.m);
    await t.a.update(t.c, 'item-07', { stock: 11 }, t.m);
    eq((await t.row('item-07'))?.values.stock, 11, 'last write');
  });

  test('update: refused by the store (zero rows) → forbidden, never "saved"', async (t) => {
    const theirs = (await t.row('item-02')) as RecordEntry;
    await rejects(t.a.update(t.c, 'item-02', { price: 1 }, { ...t.ag, baseRevision: theirs.revision }), 'forbidden', 'contributor updates a row of someone else');
    const after = (await t.row('item-02')) as RecordEntry;
    eq(after.values.price, theirs.values.price, 'value unchanged');
    eq(after.revision, theirs.revision, 'revision unchanged');
    const mine = (await t.row('item-01')) as RecordEntry;
    const res = await t.a.update(t.c, 'item-01', { stock: 4 }, { ...t.ag, baseRevision: mine.revision });
    ok(res.revision !== mine.revision, 'a contributor may update their own row');
  });

  test('update: unknown id → not_found', async (t) => {
    await rejects(t.a.update(t.c, 'item-404', { stock: 1 }, t.m), 'not_found', 'unknown id');
  });

  /* remove */
  test('remove: deletes the row; then get → null and update → not_found', async (t) => {
    const e = (await t.row('item-05')) as RecordEntry;
    await t.a.remove(t.c, 'item-05', { ...t.m, baseRevision: e.revision });
    eq(await t.row('item-05'), null, 'gone');
    ok(!ids(await t.all()).includes('item-05'), 'not listed');
    await rejects(t.a.update(t.c, 'item-05', { stock: 1 }, t.m), 'not_found', 'update after delete');
    await rejects(t.a.remove(t.c, 'item-05', t.m), 'not_found', 'delete twice');
  });

  test('remove: stale baseRevision → conflict; refused by the store → forbidden; row kept', async (t) => {
    const e = (await t.row('item-04')) as RecordEntry;
    await t.a.update(t.c, 'item-04', { stock: 8 }, t.m);
    await rejects(t.a.remove(t.c, 'item-04', { ...t.m, baseRevision: e.revision }), 'conflict', 'stale revision');
    await rejects(t.a.remove(t.c, 'item-04', t.ag), 'forbidden', 'contributor deletes a row of someone else');
    ok(await t.row('item-04'), 'row kept');
  });

  /* the core in front of the adapter */
  test('core: invalid values never reach the adapter (validation_failed, field_not_editable)', async (t) => {
    const spy = countingAdapter(t.a);
    const cms = createCms({ schema: t.fx.schema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2', records: spy.adapter, principal: t.fx.principals.editor });
    const err = await rejects(
      cms.createEntry({ collection: 'items', values: { title: '', category: 'toys', price: -1, stock: 1.5, releasedOn: '2025-02-30' } }),
      'validation_failed',
      'bad values',
    );
    const paths = ((err.details?.issues ?? []) as Array<{ path: string }>).map((i) => i.path).sort();
    eq(paths, ['category', 'price', 'releasedOn', 'stock', 'title'], 'every issue reported');
    await rejects(cms.updateEntry({ collection: 'items', id: 'item-01', values: { secret: 'x' } }), 'field_not_editable', 'undeclared field');
    eq(spy.writes(), 0, 'no write reached the adapter');
  });

  test('core: AI never deletes and must act on behalf of someone', async (t) => {
    const spy = countingAdapter(t.a);
    const ai = { ...t.fx.principals.editor, access: { write: true, actor: 'ai' as const } };
    const base = { schema: t.fx.schema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2' as const, records: spy.adapter, access: ai.access };
    const cms = createCms({ ...base, principal: { ...ai, onBehalfOf: 'editor@example.test' } });
    await rejects(cms.deleteEntry({ collection: 'items', id: 'item-01' }), 'forbidden', 'AI delete');
    const anonymousAi = createCms({ ...base, principal: ai });
    const e = (await t.row('item-01')) as RecordEntry;
    await rejects(anonymousAi.updateEntry({ collection: 'items', id: 'item-01', values: { stock: 5 }, baseRevision: e.revision }), 'forbidden', 'AI without onBehalfOf');
    eq(spy.writes(), 0, 'no write reached the adapter');
    const res = await cms.updateEntry({ collection: 'items', id: 'item-01', values: { stock: 5 }, baseRevision: e.revision });
    ok(res.revision !== e.revision, 'AI update on behalf of a person works');
  });

  /* per-row rights and bulk changes */
  const OWN = ['item-01', 'item-03', 'item-06', 'item-07']; // owner contributor-1
  const coreFor = (t: Harness, principal: Principal, adapter: RecordAdapter = t.a) => {
    const events: RecordWriteEvent[] = [];
    const cms = createCms({
      schema: t.fx.schema,
      adapter: createMemoryAdapter(),
      protocol: 'mosto-cms/2',
      records: adapter,
      principal,
      ...(t.request ? { request: t.request(principal) } : {}),
      revalidate: (e) => void events.push(e),
    });
    return { cms, events };
  };
  const statusOf = (r: BulkItemResult) => (r.ok ? 'ok' : r.code);

  test('permissions (when the adapter has it): the store rule per row, for a whole page', async (t) => {
    if (!t.a.permissions) return;
    const all = t.fx.rows.map((r) => r.id);
    const mine = await t.a.permissions(t.c, all, t.ag);
    for (const id of all) {
      const own = OWN.includes(id);
      eq(Boolean(mine[id]?.update), own, `contributor update right on ${id}`);
      eq(Boolean(mine[id]?.remove), own, `contributor remove right on ${id}`);
    }
    const theirs = await t.a.permissions(t.c, all, t.m);
    ok(all.every((id) => theirs[id]?.update === true && theirs[id]?.remove === true), 'editor may change every row');
    const unknown = await t.a.permissions(t.c, ['item-404'], t.m);
    ok(!unknown['item-404']?.update && !unknown['item-404']?.remove, 'no rights on an unknown id');
  });

  test('core rights: queryEntries asks the adapter at most once per page; the answer matches the store', async (t) => {
    let calls = 0;
    const counted: RecordAdapter = { ...wrap(t.a), ...(t.a.permissions ? { permissions: (...args) => (calls++, (t.a.permissions as NonNullable<RecordAdapter['permissions']>)(...args)) } : {}) };
    const { cms } = coreFor(t, t.fx.principals.contributor, counted);
    const page = await cms.queryEntries({ collection: 'items', withPermissions: true, limit: 8, sort: [{ field: 'title', dir: 'asc' }] });
    ok(calls <= 1, `one permissions call per page, got ${calls}`);
    for (const e of page.entries) {
      const own = OWN.includes(e.id);
      if (t.a.permissions) eq(e.can, { update: own, remove: own }, `can of ${e.id}`);
      else eq(e.can, { update: true, remove: true }, `can of ${e.id} without per-row rights`);
    }
    const one = await cms.getEntry({ collection: 'items', id: 'item-02', withPermissions: true });
    eq(one.can, t.a.permissions ? { update: false, remove: false } : { update: true, remove: true }, 'getEntry rights');
  });

  test('core bulk: updateEntries gives one result per row (ok, forbidden, conflict, not_found) and one revalidation', async (t) => {
    const { cms, events } = coreFor(t, t.fx.principals.contributor);
    const r1 = (await t.row('item-01')) as RecordEntry;
    const r2 = (await t.row('item-02')) as RecordEntry;
    const r3 = (await t.row('item-03')) as RecordEntry;
    await t.a.update(t.c, 'item-03', { stock: 42 }, t.m); // moves item-03: its revision in the batch is stale
    const res = await cms.updateEntries({
      collection: 'items',
      items: [
        { id: 'item-01', baseRevision: r1.revision },
        { id: 'item-02', baseRevision: r2.revision },
        { id: 'item-03', baseRevision: r3.revision },
        { id: 'item-404' },
      ],
      values: { published: false },
    });
    eq(res.results.map((r) => [r.id, statusOf(r)]), [['item-01', 'ok'], ['item-02', 'forbidden'], ['item-03', 'conflict'], ['item-404', 'not_found']], 'results');
    eq([res.succeeded, res.failed], [1, 3], 'counts');
    const a1 = (await t.row('item-01')) as RecordEntry;
    eq(a1.values.published, false, 'item-01 written');
    ok(a1.revision !== r1.revision, 'item-01 revision moved');
    eq((res.results[0] as { revision?: string }).revision, a1.revision, 'new revision returned');
    const a2 = (await t.row('item-02')) as RecordEntry;
    eq([a2.values.published, a2.revision], [true, r2.revision], 'item-02 untouched (refused rows never look saved)');
    eq((await t.row('item-03'))?.values.published, false, 'item-03 still at its own value');
    eq(events, [{ op: 'updateEntries', collection: 'items', ids: ['item-01'] }], 'one revalidation, written ids only');
  });

  test('core bulk: reassign a relation and set a select, rows of others refused per row', async (t) => {
    const { cms } = coreFor(t, t.fx.principals.editor);
    const res = await cms.updateEntries({ collection: 'items', items: [{ id: 'item-02' }, { id: 'item-04' }], values: { owner: 'contributor-1', category: 'games' } });
    eq(res.results.map(statusOf), ['ok', 'ok'], 'editor reassigns');
    sameValues(await t.row('item-04'), { owner: 'contributor-1', category: 'games' }, 'item-04');
    const { cms: asContributor } = coreFor(t, t.fx.principals.contributor);
    const back = await asContributor.updateEntries({ collection: 'items', items: [{ id: 'item-04' }, { id: 'item-05' }], values: { owner: 'contributor-2' } });
    // item-04 is now theirs but handing it to someone else breaks the rule (WITH CHECK): forbidden; item-05 is not theirs.
    eq(back.results.map(statusOf), ['forbidden', 'forbidden'], 'contributor cannot give rows away or take others');
    eq((await t.row('item-04'))?.values.owner, 'contributor-1', 'item-04 kept');
  });

  test('core bulk: deleteEntries per row; refused rows stay; one revalidation', async (t) => {
    const { cms, events } = coreFor(t, t.fx.principals.contributor);
    const res = await cms.deleteEntries({ collection: 'items', items: [{ id: 'item-06' }, { id: 'item-04' }, { id: 'item-404' }] });
    eq(res.results.map((r) => [r.id, statusOf(r)]), [['item-06', 'ok'], ['item-04', 'forbidden'], ['item-404', 'not_found']], 'results');
    eq(await t.row('item-06'), null, 'item-06 deleted');
    ok(await t.row('item-04'), 'item-04 kept');
    eq(events, [{ op: 'deleteEntries', collection: 'items', ids: ['item-06'] }], 'one revalidation');
  });

  return cases.map(([name, fn]) => ({
    name,
    run: async () => {
      const fx = recordContractFixture();
      const subject = await setup(fx);
      const ctxFor = subject.ctxFor ?? ((principal: Principal) => ({ principal }));
      const m = ctxFor(fx.principals.editor);
      const ag = ctxFor(fx.principals.contributor);
      const a = subject.adapter;
      const c = fx.collection;
      const q = (partial: Partial<Query> = {}, ctx: Ctx = m) =>
        a.query(c, { filters: [], sort: [{ field: 'title', dir: 'asc' }], limit: 25, ...partial }, ctx);
      const t: Harness = {
        ...(subject.requestFor ? { request: subject.requestFor } : {}),
        fx,
        a,
        c,
        m,
        ag,
        q,
        all: async (partial = {}) => (await q({ limit: 200, ...partial })).entries,
        row: (id) => a.get(c, id, m),
      };
      try {
        await fn(t);
      } finally {
        await subject.teardown?.();
      }
    },
  }));
}

/** The adapter's methods without `permissions` (for wrappers that add their own). */
function wrap(inner: RecordAdapter): RecordAdapter {
  return {
    name: inner.name,
    query: (...a) => inner.query(...a),
    get: (...a) => inner.get(...a),
    create: (...a) => inner.create(...a),
    update: (...a) => inner.update(...a),
    remove: (...a) => inner.remove(...a),
  };
}

/** Wraps an adapter to count write calls (to prove the core refused before calling it). */
function countingAdapter(inner: RecordAdapter): { adapter: RecordAdapter; writes(): number } {
  let writes = 0;
  const adapter: RecordAdapter = {
    name: inner.name,
    query: (...a) => inner.query(...a),
    get: (...a) => inner.get(...a),
    create: (...a) => (writes++, inner.create(...a)),
    update: (...a) => (writes++, inner.update(...a)),
    remove: (...a) => (writes++, inner.remove(...a)),
  };
  return { adapter, writes: () => writes };
}

type ItFn = (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
type DescribeFn = (name: string, fn: () => void) => unknown;

/**
 * Register the contract with a test runner. `describe` is optional (cases are
 * then registered at the top level). `timeout` is passed to `it` (ms).
 */
export function runRecordAdapterContract(
  setup: RecordContractSetup,
  runner: { it: ItFn; describe?: DescribeFn; name?: string; timeout?: number },
): void {
  const register = () => {
    for (const c of recordAdapterContract(setup)) runner.it(c.name, c.run, runner.timeout);
  };
  if (runner.describe) runner.describe(runner.name ?? 'record adapter contract', register);
  else register();
}

export * from './media-contract.js';
export * from './history-contract.js';

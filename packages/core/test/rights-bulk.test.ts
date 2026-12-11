/**
 * Phase 2b of record collections: roles per collection (a matrix of callers),
 * per-row rights (opt-in, one adapter call per page), bulk changes
 * (`updateEntries`, `deleteEntries`: per-row results, never atomic) and the
 * preview link. Fake shop data only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import {
  CmsError,
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  handleRequest,
  MAX_BULK_ITEMS,
  recordBulkConfig,
  recordPreviewUrl,
  validateSchema,
  type Access,
  type BulkItemResult,
  type CmsErrorCode,
  type MostoCmsSchema,
  type Principal,
  type RecordAdapter,
  type RecordCollectionDef,
  type RecordWriteEvent,
} from '../src/index.js';
import { contributor, editor, pagesFile, productRows, recordsSchema, recordsSetup } from './fixtures/records.js';
import { expectCode } from './helpers.js';

const jsonSchema = JSON.parse(readFileSync(fileURLToPath(new URL('../schema.json', import.meta.url)), 'utf8'));
const validateJson = new Ajv2020.default({ allErrors: true, strict: false }).compile(jsonSchema);

function issuesOf(input: unknown): string {
  try {
    validateSchema(input);
  } catch (err) {
    return ((err as CmsError).details?.issues as string[]).join('\n');
  }
  return '';
}

function withProducts(patch: (c: Record<string, unknown>) => void): MostoCmsSchema {
  const s = structuredClone(recordsSchema) as MostoCmsSchema;
  patch(s.collections.find((c) => c.key === 'products') as unknown as Record<string, unknown>);
  return s;
}

const products = (schema: MostoCmsSchema = recordsSchema) =>
  validateSchema(schema).collections.find((c) => c.key === 'products') as RecordCollectionDef;

const statusOf = (r: BulkItemResult) => (r.ok ? 'ok' : r.code);

/* ------------------------------- schema ------------------------------- */

describe('schema: rowRights, bulk, preview', () => {
  it('accepts the blocks, also against the published JSON Schema', () => {
    expect(validateJson(recordsSchema)).toBe(true);
    expect(recordBulkConfig(products())).toEqual({
      status: true,
      fields: [{ field: 'state', values: ['reserved', 'sold'] }, { field: 'supplier' }],
      delete: true,
      maxItems: MAX_BULK_ITEMS,
    });
    expect(MAX_BULK_ITEMS).toBe(50);
  });

  it('checks every bulk field against the declared fields', () => {
    const bad = withProducts((c) => {
      c.rowRights = 'yes';
      c.bulk = {
        status: true,
        delete: 'please',
        extra: 1,
        fields: [
          { field: 'ghost' },
          { field: 'price' },
          { field: 'updatedAt' },
          { field: 'online' },
          { field: 'state', values: ['gone'] },
          { field: 'state' },
          { field: 'supplier', values: ['s1'] },
          { field: 'giftWrap', values: [] },
        ],
      };
    });
    const issues = issuesOf(bad);
    expect(issues).toMatch(/rowRights: must be a boolean/);
    expect(issues).toMatch(/bulk\.extra: unknown/);
    expect(issues).toMatch(/bulk\.delete: must be a boolean/);
    expect(issues).toMatch(/bulk\.fields\[0\]\.field: "ghost" is not a declared field/);
    expect(issues).toMatch(/bulk\.fields\[1\]\.field: a number field cannot be changed in bulk/);
    expect(issues).toMatch(/bulk\.fields\[2\]\.field: (a date field cannot|is read-only)/);
    expect(issues).toMatch(/bulk\.fields\[3\]\.field: is the status field: use bulk\.status/);
    expect(issues).toMatch(/bulk\.fields\[4\]\.values\[0\]: must be a value of the select field/);
    expect(issues).toMatch(/bulk\.fields\[5\]: duplicate field state/);
    expect(issues).toMatch(/bulk\.fields\[6\]\.values: is not allowed on a relation field/);
    expect(issues).toMatch(/bulk\.fields\[7\]\.values: must be a non-empty list/);
    expect(validateJson(bad)).toBe(false);
  });

  it('bulk.status needs a status block', () => {
    expect(issuesOf(withProducts((c) => delete c.status))).toMatch(/bulk\.status: needs a status block/);
  });

  it('checks the preview url and its placeholders', () => {
    for (const url of ['shop/{id}', '//evil.example/{id}', 'javascript:alert(1)', '/shop/{id} x', '/a"b']) {
      expect(issuesOf(withProducts((c) => (c.preview = { url })))).toMatch(/preview\.url: must be a site path/);
    }
    expect(issuesOf(withProducts((c) => (c.preview = { url: '/shop/{ghost}' })))).toMatch(/\{ghost\} is not a declared field/);
    expect(issuesOf(withProducts((c) => (c.preview = { url: 'https://shop.example/{en.name}?v={id}' })))).toBe('');
  });

  it('recordPreviewUrl fills placeholders, URL-encoded; an empty value means no link', () => {
    const c = products(withProducts((x) => (x.preview = { url: '/shop/{en.name}/{id}' })));
    expect(recordPreviewUrl(c, { id: 'p 1', values: { 'en.name': 'Blue/lamp' } })).toBe('/shop/Blue%2Flamp/p%201');
    expect(recordPreviewUrl(c, { id: 'p1', values: { 'en.name': null } })).toBeNull();
    expect(recordPreviewUrl(products(withProducts((x) => delete x.preview)), { id: 'p1', values: {} })).toBeNull();
  });

  it('listEditableFields reports bulk, preview and the bulk capabilities', () => {
    const { cms } = recordsSetup();
    const info = cms.listEditableFields({ collection: 'products' })[0] as { bulk?: unknown; preview?: unknown; capabilities: Record<string, boolean> };
    expect(info.bulk).toMatchObject({ status: true, delete: true, maxItems: 50 });
    expect(info.preview).toEqual({ url: '/shop/{id}' });
    expect(info.capabilities).toMatchObject({ permissions: true, bulkUpdate: true, bulkDelete: true });
  });
});

/* ----------------------------- role matrix ----------------------------- */

type Caller = { name: string; principal: Principal; access: Access };
const callers: Caller[] = [
  { name: 'manager (editor role, host session)', principal: editor, access: editor.access },
  { name: 'agent (contributor role, host session)', principal: contributor, access: contributor.access },
  {
    name: 'signed-in person with no role',
    principal: { ...editor, id: 'u-nobody', roles: [], via: 'editor-session' },
    access: { write: true, actor: 'human' },
  },
  {
    name: 'connector key (no roles)',
    principal: { id: 'key:k1', email: 'connector@example.test', name: 'Connector', roles: [], access: { write: true, actor: 'human' }, via: 'key' },
    access: { write: true, actor: 'human' },
  },
  {
    name: 'AI on behalf of the manager',
    principal: { ...editor, via: 'key', onBehalfOf: editor.email },
    access: { write: true, actor: 'ai' },
  },
];

type Op = 'query' | 'get' | 'create' | 'update' | 'delete' | 'bulkUpdate' | 'bulkDelete';
const OPS: Op[] = ['query', 'get', 'create', 'update', 'delete', 'bulkUpdate', 'bulkDelete'];

// What each caller gets on p1 (supplier s1: a contributor may write it) under roles
// read/write [editor, contributor], delete [editor].
const EXPECTED: Record<string, Record<Op, 'ok' | CmsErrorCode>> = {
  'manager (editor role, host session)': { query: 'ok', get: 'ok', create: 'ok', update: 'ok', delete: 'ok', bulkUpdate: 'ok', bulkDelete: 'ok' },
  'agent (contributor role, host session)': { query: 'ok', get: 'ok', create: 'ok', update: 'ok', delete: 'forbidden', bulkUpdate: 'ok', bulkDelete: 'forbidden' },
  'signed-in person with no role': { query: 'forbidden', get: 'forbidden', create: 'forbidden', update: 'forbidden', delete: 'forbidden', bulkUpdate: 'forbidden', bulkDelete: 'forbidden' },
  'connector key (no roles)': { query: 'forbidden', get: 'forbidden', create: 'forbidden', update: 'forbidden', delete: 'forbidden', bulkUpdate: 'forbidden', bulkDelete: 'forbidden' },
  'AI on behalf of the manager': { query: 'ok', get: 'ok', create: 'ok', update: 'ok', delete: 'forbidden', bulkUpdate: 'ok', bulkDelete: 'forbidden' },
};

describe('roles: the core refuses what the schema forbids, before the adapter', () => {
  for (const caller of callers) {
    for (const op of OPS) {
      it(`${caller.name}: ${op} → ${EXPECTED[caller.name]![op]}`, async () => {
        const { cms, records } = recordsSetup({ principal: caller.principal, access: caller.access });
        const before = { ...records.calls };
        const call = (): Promise<unknown> => {
          switch (op) {
            case 'query':
              return cms.queryEntries({ collection: 'products' });
            case 'get':
              return cms.getEntry({ collection: 'products', id: 'p1' });
            case 'create':
              return cms.createEntry({ collection: 'products', values: { 'en.name': 'Stool', supplier: 's1' } });
            case 'update':
              return cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 255 }, baseRevision: 'rev-1' });
            case 'delete':
              return cms.deleteEntry({ collection: 'products', id: 'p1' });
            case 'bulkUpdate':
              return cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: 'rev-1' }], values: { online: false } });
            case 'bulkDelete':
              return cms.deleteEntries({ collection: 'products', items: [{ id: 'p1' }] });
          }
        };
        const want = EXPECTED[caller.name]![op];
        if (want === 'ok') {
          const out = (await call()) as { results?: BulkItemResult[] };
          if (out.results) expect(out.results.map(statusOf)).toEqual(['ok']);
        } else {
          await expectCode(call(), want);
          const writes = ['create', 'update', 'remove'] as const;
          for (const w of writes) expect(records.calls[w], `${w} reached the adapter`).toBe(before[w]);
          if (op === 'query' || op === 'get') expect(records.calls.query + records.calls.get).toBe(before.query + before.get);
        }
      });
    }
  }

  it('describe tells each caller what it may do', () => {
    const caps = (caller: Caller) =>
      recordsSetup({ principal: caller.principal, access: caller.access }).cms.describe().collections.find((c) => c.key === 'products')?.capabilities ?? null;
    expect(caps(callers[0]!)).toMatchObject({ update: true, delete: true, bulkUpdate: true, bulkDelete: true });
    expect(caps(callers[1]!)).toMatchObject({ update: true, delete: false, bulkUpdate: true, bulkDelete: false });
    expect(caps(callers[2]!)).toBeNull(); // not even listed
    expect(caps(callers[3]!)).toBeNull();
    expect(caps(callers[4]!)).toMatchObject({ update: true, delete: false, bulkUpdate: true, bulkDelete: false });
  });

  it('a read-only scope (write: false) may read but never write, bulk included', async () => {
    const { cms, records } = recordsSetup({ access: { write: false, actor: 'human' } });
    expect((await cms.queryEntries({ collection: 'products' })).entries.length).toBeGreaterThan(0);
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: 'p1' }], values: { online: false } }), 'forbidden');
    await expectCode(cms.deleteEntries({ collection: 'products', items: [{ id: 'p1' }] }), 'forbidden');
    expect(records.calls.update + records.calls.remove).toBe(0);
  });
});

/* ------------------------------ row rights ------------------------------ */

describe('per-row rights', () => {
  it('opt-in: ONE permissions call per page, rows narrowed by the store', async () => {
    const { cms, records } = recordsSetup({ principal: contributor });
    const page = await cms.queryEntries({ collection: 'products', withPermissions: true, limit: 3 });
    expect(records.calls.permissions).toBe(1);
    expect(page.entries.map((e) => [e.id, e.can])).toEqual([
      ['p1', { update: true, remove: false }], // delete is editor-only by role
      ['p2', { update: false, remove: false }], // supplier s2: the store refuses contributors
      ['p3', { update: true, remove: false }],
    ]);
    await cms.queryEntries({ collection: 'products', limit: 3 });
    expect(records.calls.permissions).toBe(1); // not asked: no call
  });

  it('without rowRights: every row carries the collection rights and the store is not asked', async () => {
    const schema = withProducts((c) => delete c.rowRights);
    const records = createMemoryRecordAdapter({ rows: { products: productRows }, canWrite: () => false });
    const cms = createCms({ schema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor });
    const page = await cms.queryEntries({ collection: 'products', withPermissions: true });
    expect(page.entries.every((e) => e.can?.update === true && e.can.remove === true)).toBe(true);
    expect(records.calls.permissions).toBe(0);
    expect(cms.describe().collections.find((c) => c.key === 'products')?.capabilities?.permissions).toBe(false);
  });

  it('getEntry returns the rights of that row with withPermissions', async () => {
    const { cms, records } = recordsSetup({ principal: contributor });
    expect((await cms.getEntry({ collection: 'products', id: 'p2', withPermissions: true })).can).toEqual({ update: false, remove: false });
    expect((await cms.getEntry({ collection: 'products', id: 'p1', withPermissions: true })).can).toEqual({ update: true, remove: false });
    expect((await cms.getEntry({ collection: 'products', id: 'p1' })).can).toBeUndefined();
    expect(records.calls.permissions).toBe(2);
  });

  it('a row the adapter leaves out gets no rights; an AI caller never gets remove', async () => {
    const inner = createMemoryRecordAdapter({ rows: { products: productRows } });
    const records: RecordAdapter = { ...inner, name: 'partial', permissions: async () => ({ p1: { update: true, remove: true } }) };
    const ai = createCms({
      schema: recordsSchema,
      adapter: createMemoryAdapter(pagesFile),
      protocol: 'mosto-cms/2',
      records,
      principal: { ...editor, onBehalfOf: editor.email },
      access: { write: true, actor: 'ai' },
    });
    const page = await ai.queryEntries({ collection: 'products', withPermissions: true, limit: 3 });
    expect(page.entries.map((e) => [e.id, e.can])).toEqual([
      ['p1', { update: true, remove: false }],
      ['p2', { update: false, remove: false }],
      ['p3', { update: false, remove: false }],
    ]);
  });
});

/* -------------------------------- bulk -------------------------------- */

describe('updateEntries', () => {
  it('per-row results: ok, forbidden (store), conflict (stale), not_found; one revalidation with the written ids', async () => {
    const { cms, records, events } = recordsSetup({ principal: contributor });
    const page = await cms.queryEntries({ collection: 'products', limit: 3 });
    const rev = Object.fromEntries(page.entries.map((e) => [e.id, e.revision]));
    // p3 moves after it was read: its revision is stale in the batch.
    await cms.updateEntry({ collection: 'products', id: 'p3', values: { price: 901 } });
    const res = await cms.updateEntries({
      collection: 'products',
      items: [
        { id: 'p1', baseRevision: rev.p1 as string },
        { id: 'p2', baseRevision: rev.p2 as string },
        { id: 'p3', baseRevision: rev.p3 as string },
        { id: 'p9' },
      ],
      values: { online: false },
    });
    expect(res.results.map((r) => [r.id, statusOf(r)])).toEqual([
      ['p1', 'ok'],
      ['p2', 'forbidden'],
      ['p3', 'conflict'],
      ['p9', 'not_found'],
    ]);
    expect(res).toMatchObject({ succeeded: 1, failed: 3 });
    const ok = res.results[0] as { revision?: string };
    expect(ok.revision).toBe(records.rows('products').find((r) => r.id === 'p1')?.revision);
    expect(records.rows('products').map((r) => [r.id, r.values.online])).toEqual([
      ['p1', false],
      ['p2', true],
      ['p3', false], // unchanged by the batch (it was already false)
    ]);
    expect(records.rows('products').find((r) => r.id === 'p3')?.values.price).toBe(901);
    // One event for the single update, one for the batch with only what was written.
    expect(events.slice(1)).toEqual([{ op: 'updateEntries', collection: 'products', ids: ['p1'] }]);
  });

  it('no revalidation when nothing was written', async () => {
    const { cms, events } = recordsSetup({ principal: contributor });
    const res = await cms.updateEntries({ collection: 'products', items: [{ id: 'p2' }], values: { state: 'sold' } });
    expect(res.results.map(statusOf)).toEqual(['forbidden']);
    expect(events).toEqual([]);
  });

  it('only declared bulk fields and values; checked once, before any write', async () => {
    const { cms, records } = recordsSetup();
    const items = [{ id: 'p1' }, { id: 'p2' }];
    const notBulk = await expectCode(cms.updateEntries({ collection: 'products', items, values: { price: 1 } }), 'field_not_editable');
    expect(notBulk.details?.reason).toBe('not_bulk');
    const wrong = await expectCode(cms.updateEntries({ collection: 'products', items, values: { state: 'available' } }), 'validation_failed');
    expect(wrong.details?.issues).toEqual([{ path: 'state', code: 'option', message: 'cannot be set to "available" in bulk' }]);
    await expectCode(cms.updateEntries({ collection: 'products', items, values: { state: 'broken' } }), 'validation_failed');
    await expectCode(cms.updateEntries({ collection: 'products', items, values: {} }), 'bad_request');
    expect(records.calls.update).toBe(0);
    const res = await cms.updateEntries({ collection: 'products', items, values: { state: 'sold', supplier: 's1' } });
    expect(res.results.map(statusOf)).toEqual(['ok', 'ok']);
    expect(records.rows('products').filter((r) => r.values.state === 'sold').map((r) => r.id)).toEqual(['p1', 'p2']);
    const cleared = await cms.updateEntries({ collection: 'products', items, values: { supplier: null } });
    expect(cleared.succeeded).toBe(2);
  });

  it('item checks: 1-50 distinct ids, too many is too_large', async () => {
    const { cms, records } = recordsSetup();
    await expectCode(cms.updateEntries({ collection: 'products', items: [], values: { online: true } }), 'bad_request');
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: 'p1' }, { id: 'p1' }], values: { online: true } }), 'bad_request');
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: '' }], values: { online: true } }), 'bad_request');
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: '' }], values: { online: true } }), 'bad_request');
    const many = Array.from({ length: 51 }, (_, i) => ({ id: `x${i}` }));
    await expectCode(cms.updateEntries({ collection: 'products', items: many, values: { online: true } }), 'too_large');
    expect(records.calls.update).toBe(0);
    const fifty = Array.from({ length: 50 }, (_, i) => ({ id: `x${i}` }));
    const res = await cms.updateEntries({ collection: 'products', items: fifty, values: { online: true } });
    expect(res.results).toHaveLength(50);
    expect(new Set(res.results.map(statusOf))).toEqual(new Set(['not_found']));
  });

  it('a collection with no bulk block: unsupported', async () => {
    const schema = withProducts((c) => delete c.bulk);
    const cms = createCms({ schema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records: createMemoryRecordAdapter({ rows: { products: productRows } }), principal: editor });
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: 'p1' }], values: { online: false } }), 'unsupported');
    await expectCode(cms.deleteEntries({ collection: 'products', items: [{ id: 'p1' }] }), 'unsupported');
    expect(cms.describe().collections.find((c) => c.key === 'products')?.capabilities).toMatchObject({ bulkUpdate: false, bulkDelete: false });
  });

  it('AI: needs onBehalfOf and a baseRevision for every item', async () => {
    const anonymous = recordsSetup({ access: { write: true, actor: 'ai' } });
    await expectCode(anonymous.cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: 'x' }], values: { online: false } }), 'forbidden');
    const { cms, records } = recordsSetup({ principal: { ...editor, onBehalfOf: editor.email }, access: { write: true, actor: 'ai' } });
    const p1 = await cms.getEntry({ collection: 'products', id: 'p1' });
    await expectCode(cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: p1.revision }, { id: 'p2' }], values: { online: false } }), 'bad_request');
    expect(records.calls.update).toBe(0);
    const res = await cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: p1.revision }], values: { online: false } });
    expect(res.results.map(statusOf)).toEqual(['ok']);
    const h = await cms.entryHistory({ collection: 'products', id: 'p1' });
    expect(h.entries[0]?.actor).toMatchObject({ ai: true, onBehalfOf: editor.email });
  });

  it('a store validation error becomes a per-row validation_failed with the field; a lost session stops the batch', async () => {
    const inner = createMemoryRecordAdapter({ rows: { products: productRows } });
    let n = 0;
    const records: RecordAdapter = {
      ...inner,
      name: 'flaky',
      async update(c, id, values, ctx) {
        n++;
        if (id === 'p1') throw new CmsError('validation_failed', 'duplicate', { issues: [{ path: 'supplier', code: 'unique', message: 'is already used by another entry' }] });
        if (id === 'p2') throw new Error('socket hang up at 10.0.0.1');
        if (id === 'p3') throw new CmsError('unauthorized', 'session expired');
        return inner.update(c, id, values, ctx);
      },
    };
    const events: RecordWriteEvent[] = [];
    const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor, revalidate: (e) => void events.push(e) });
    const res = await cms.updateEntries({ collection: 'products', items: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }, { id: 'p4' }], values: { supplier: 's2' } });
    expect(res.results).toEqual([
      { id: 'p1', ok: false, code: 'validation_failed', message: 'duplicate', issues: [{ path: 'supplier', code: 'unique', message: 'is already used by another entry' }] },
      { id: 'p2', ok: false, code: 'internal', message: 'the store failed on this entry' },
      { id: 'p3', ok: false, code: 'unauthorized', message: 'session expired' },
      { id: 'p4', ok: false, code: 'unauthorized', message: 'session expired' },
    ]);
    expect(n).toBe(3); // p4 was never tried
    expect(events).toEqual([]);
  });
});

describe('deleteEntries', () => {
  it('per-row results; stale revision → conflict; one revalidation', async () => {
    const { cms, records, events } = recordsSetup();
    const p1 = await cms.getEntry({ collection: 'products', id: 'p1' });
    await cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 251 } });
    const res = await cms.deleteEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: p1.revision }, { id: 'p2' }, { id: 'p3' }, { id: 'p9' }] });
    expect(res.results.map((r) => [r.id, statusOf(r)])).toEqual([
      ['p1', 'conflict'],
      ['p2', 'ok'],
      ['p3', 'ok'],
      ['p9', 'not_found'],
    ]);
    expect(records.rows('products').map((r) => r.id)).toEqual(['p1']);
    expect(events.at(-1)).toEqual({ op: 'deleteEntries', collection: 'products', ids: ['p2', 'p3'] });
  });

  it('rows the store refuses stay, reported forbidden', async () => {
    const schema = withProducts((c) => ((c.roles as Record<string, unknown>).delete = ['editor', 'contributor']));
    const records = createMemoryRecordAdapter({ rows: { products: productRows }, canWrite: (_c, row) => row.values.supplier !== 's2' });
    const cms = createCms({ schema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: contributor });
    const res = await cms.deleteEntries({ collection: 'products', items: [{ id: 'p1' }, { id: 'p2' }] });
    expect(res.results.map(statusOf)).toEqual(['ok', 'forbidden']);
    expect(records.rows('products').map((r) => r.id)).toEqual(['p2', 'p3']);
  });

  it('bulk.delete with a list of roles: others may delete one entry, never in bulk', async () => {
    const schema = withProducts((c) => {
      (c.roles as Record<string, unknown>).delete = ['editor', 'contributor'];
      (c.bulk as Record<string, unknown>).delete = ['editor'];
    });
    expect(recordBulkConfig(products(schema))).toMatchObject({ delete: true, deleteRoles: ['editor'] });
    expect(validateJson(schema), JSON.stringify(validateJson.errors)).toBe(true);
    const records = createMemoryRecordAdapter({ rows: { products: productRows } });
    const agent = createCms({ schema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: contributor });
    const caps = agent.describe().collections.find((c) => c.key === 'products')?.capabilities;
    expect(caps).toMatchObject({ delete: true, bulkDelete: false });
    const why = await expectCode(agent.deleteEntries({ collection: 'products', items: [{ id: 'p1' }] }), 'forbidden');
    expect(why.details?.reason).toBe('role');
    expect(records.calls.remove).toBe(0);
    await agent.deleteEntry({ collection: 'products', id: 'p1' });
    expect(records.rows('products').map((r) => r.id)).toEqual(['p2', 'p3']);
    const manager = createCms({ schema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor });
    expect(manager.describe().collections.find((c) => c.key === 'products')?.capabilities).toMatchObject({ delete: true, bulkDelete: true });
    const res = await manager.deleteEntries({ collection: 'products', items: [{ id: 'p2' }] });
    expect(res.results.map(statusOf)).toEqual(['ok']);
    expect(issuesOf(withProducts((c) => ((c.bulk as Record<string, unknown>).delete = [])))).toContain('bulk.delete');
    expect(issuesOf(withProducts((c) => ((c.bulk as Record<string, unknown>).delete = ['editor', ''])))).toContain('bulk.delete');
  });

  it('AI never deletes, even in bulk: refused before anything else', async () => {
    const ai = recordsSetup({ principal: { ...editor, onBehalfOf: editor.email }, access: { write: true, actor: 'ai' } });
    const why = await expectCode(ai.cms.deleteEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: 'x' }] }), 'forbidden');
    expect(why.details?.reason).toBe('ai_cannot_delete');
    const err = await expectCode(ai.cms.deleteEntries({ collection: 'nope', items: [] }), 'forbidden');
    expect(err.details?.reason).toBe('ai_cannot_delete');
    expect(ai.records.calls.remove).toBe(0);
  });
});

describe('protocol', () => {
  it('v2 clients call the bulk ops; v1 clients do not know them', async () => {
    const { cms } = recordsSetup();
    const ok = await handleRequest(cms, { op: 'updateEntries', input: { collection: 'products', items: [{ id: 'p1' }, { id: 'p9' }], values: { online: false } } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, result: { succeeded: 1, failed: 1 } });
    const del = await handleRequest(cms, { op: 'deleteEntries', input: { collection: 'products', items: [{ id: 'p3' }] } });
    expect(del.body).toMatchObject({ ok: true, result: { results: [{ id: 'p3', ok: true }] } });
    const tooMany = await handleRequest(cms, { op: 'deleteEntries', input: { collection: 'products', items: Array.from({ length: 51 }, (_, i) => ({ id: `x${i}` })) } });
    expect(tooMany.status).toBe(413);
    const bad = await handleRequest(cms, { op: 'updateEntries', input: { collection: 'products', items: 'p1', values: { online: false } } });
    expect(bad.status).toBe(400);
    const rights = await handleRequest(cms, { op: 'getEntry', input: { collection: 'products', id: 'p1', withPermissions: true } });
    expect(rights.body).toMatchObject({ ok: true, result: { id: 'p1', can: { update: true, remove: true } } });
    const v1 = recordsSetup({ protocol: 'mosto-cms/1' });
    const refused = await handleRequest(v1.cms, { op: 'updateEntries', input: { collection: 'products', items: [{ id: 'p1' }], values: { online: false } } });
    expect(refused.status).toBe(400);
    expect(v1.records.calls.update).toBe(0);
  });
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import {
  checkRecordValue,
  type CmsError,
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  handleRequest,
  negotiateProtocol,
  normalizeQuery,
  OPERATIONS,
  validateRecordValues,
  validateSchema,
  type FieldDef,
  type MostoCmsSchema,
  type RecordAdapter,
  type RecordCollectionDef,
} from '../src/index.js';
import { contributor, editor, pagesFile, productRows, recordsSchema, recordsSetup } from './fixtures/records.js';
import { expectCode } from './helpers.js';

const jsonSchema = JSON.parse(readFileSync(fileURLToPath(new URL('../schema.json', import.meta.url)), 'utf8'));
const validateJson = new Ajv2020.default({ allErrors: true, strict: false }).compile(jsonSchema);

const products = () => validateSchema(recordsSchema).collections.find((c) => c.key === 'products') as RecordCollectionDef;
const field = (path: string) => products().fields.find((f) => f.path === path) as FieldDef;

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

describe('schema v2', () => {
  it('accepts record collections, also against the published JSON Schema', () => {
    const s = validateSchema(recordsSchema);
    expect(s.version).toBe(2);
    expect(validateJson(recordsSchema)).toBe(true);
  });

  it('needs version 2 for record collections; the JSON Schema agrees', () => {
    const v1 = { ...structuredClone(recordsSchema), version: 1 };
    expect(issuesOf(v1)).toMatch(/collections\[1\]\.storage: record collections need "version": 2/);
    expect(validateJson(v1)).toBe(false);
  });

  it('keeps the new kinds out of file collections', () => {
    const s = structuredClone(recordsSchema) as MostoCmsSchema;
    s.collections[0]!.fields.push({ path: 'price', kind: 'number', label: 'Price' });
    expect(issuesOf(s)).toMatch(/fields\[1\]\.kind: "number" is only available in record collections/);
  });

  it('checks the kind properties', () => {
    const issues = issuesOf(
      withProducts((c) => {
        (c.fields as unknown[]).push(
          { path: 'a', kind: 'select', label: 'A' },
          { path: 'b', kind: 'relation', label: 'B', target: 'pages' },
          { path: 'c', kind: 'number', label: 'C', min: 5, max: 1, step: 0 },
          { path: 'd', kind: 'text', label: 'D', options: [{ value: 'x', label: 'X' }] },
          { path: 'e', kind: 'select', label: 'E', options: [{ value: 'x', label: 'X' }, { value: 'x', label: 'Y' }] },
        );
        c.file = 'x.json';
      }),
    );
    expect(issues).toMatch(/fields\[13\]\.options: a select field needs/);
    expect(issues).toMatch(/fields\[14\]\.target: a relation field needs the key of a record collection/);
    expect(issues).toMatch(/fields\[15\]\.max: must not be less than min/);
    expect(issues).toMatch(/fields\[15\]\.step: must be greater than 0/);
    expect(issues).toMatch(/fields\[16\]\.options: only select fields have it/);
    expect(issues).toMatch(/fields\[17\]\.options\[1\]: duplicate value "x"/);
    expect(issues).toMatch(/collections\[2\]\.file: record collections have no file/);
  });

  it('checks the list, status and roles blocks against the declared fields', () => {
    const issues = issuesOf(
      withProducts((c) => {
        c.list = {
          columns: ['nope'],
          search: ['price'],
          filters: [{ field: 'online', op: 'range' }, { field: 'ghost', op: 'eq' }],
          sort: { fields: ['description'], default: { field: 'price', dir: 'up' } },
          pageSize: 500,
        };
        c.status = { field: 'price', published: 1, draft: 0 };
        c.roles = { read: ['editor'], admin: ['x'] };
      }),
    );
    expect(issues).toMatch(/list\.columns\[0\]: "nope" is not a declared field/);
    expect(issues).toMatch(/list\.search\[0\]: a number field cannot be searched/);
    expect(issues).toMatch(/list\.filters\[0\]\.op: "range" does not apply to a boolean field/);
    expect(issues).toMatch(/list\.filters\[1\]\.field: "ghost" is not a declared field/);
    expect(issues).toMatch(/list\.sort\.fields\[0\]: a multiline field cannot be sorted/);
    expect(issues).toMatch(/list\.sort\.default: must be/);
    expect(issues).toMatch(/list\.pageSize: must be an integer from 1 to 200/);
    expect(issues).toMatch(/status\.field: must be a boolean or select field/);
    expect(issues).toMatch(/roles\.admin: unknown/);
  });

  it('checks status values against the field', () => {
    const issues = issuesOf(withProducts((c) => (c.status = { field: 'state', published: 'available', draft: 'gone' })));
    expect(issues).toMatch(/status\.draft: must be a value of the select field/);
  });
});

describe('record values', () => {
  it.each([
    ['price', 12.5, null],
    ['price', -1, 'min'],
    ['price', 12.3, 'step'],
    ['price', '12', 'type'],
    ['price', Number.NaN, 'type'],
    ['pieces', 2.5, 'integer'],
    ['pieces', 21, 'max'],
    ['giftWrap', false, null],
    ['giftWrap', 'yes', 'type'],
    ['state', 'sold', null],
    ['state', 'lost', 'option'],
    ['launchedOn', '2026-02-28', null],
    ['launchedOn', '2026-02-30', 'format'],
    ['launchedOn', '2026-02-28T10:00:00Z', 'format'],
    ['updatedAt', '2026-02-28T10:00:00+01:00', null],
    ['supplier', 's1', null],
    ['supplier', '', 'type'],
    ['en.name', '', 'required'],
    ['en.name', null, 'required'],
    ['it.name', null, null],
    ['en.name', 'x'.repeat(41), 'max_length'],
    ['en.name', 'two\nlines', 'single_line'],
    ['description', 'two\nlines', null],
    ['cover', 'javascript:alert(1)', 'scheme'],
  ] as const)('%s = %j → %s', (path, value, code) => {
    expect(checkRecordValue(field(path), value)?.code ?? null).toBe(code);
  });

  it('fence first (field_not_editable), then every value problem at once (validation_failed)', async () => {
    const c = products();
    await expectCode(() => validateRecordValues(c, { nope: 1 }, { mode: 'update' }), 'field_not_editable');
    const ro = await expectCode(() => validateRecordValues(c, { updatedAt: '2026-01-01T00:00:00Z' }, { mode: 'update' }), 'field_not_editable');
    expect(ro.details?.reason).toBe('read_only');
    const locked = await expectCode(() => validateRecordValues(c, { internalCode: 'Y' }, { mode: 'update', actor: 'ai' }), 'field_not_editable');
    expect(locked.details?.reason).toBe('ai_locked');
    expect(validateRecordValues(c, { internalCode: 'Y' }, { mode: 'update', actor: 'human' })).toEqual({ internalCode: 'Y' });
    const err = await expectCode(() => validateRecordValues(c, { price: -2, pieces: 0 }, { mode: 'create' }), 'validation_failed');
    expect((err.details?.issues as Array<{ path: string; code: string }>).map((i) => `${i.path}:${i.code}`)).toEqual([
      'price:min',
      'pieces:min',
      'en.name:required',
    ]);
  });
});

describe('queries', () => {
  it('applies the default sort and page size', () => {
    expect(normalizeQuery(products())).toEqual({ filters: [], sort: [{ field: 'updatedAt', dir: 'desc' }], limit: 2 });
  });

  it('accepts only declared filters and sort fields, with fitting values', async () => {
    const c = products();
    expect(
      normalizeQuery(c, {
        search: '  lamp ',
        filters: [
          { field: 'state', op: 'in', value: ['available', 'sold'] },
          { field: 'price', op: 'range', value: { max: 300 } },
        ],
        sort: [{ field: 'price', dir: 'asc' }],
        limit: 999,
        withTotal: true,
      }),
    ).toEqual({
      search: 'lamp',
      filters: [
        { field: 'state', op: 'in', value: ['available', 'sold'] },
        { field: 'price', op: 'range', value: { max: 300 } },
      ],
      sort: [{ field: 'price', dir: 'asc' }],
      limit: 200,
      withTotal: true,
    });
    await expectCode(() => normalizeQuery(c, { filters: [{ field: 'state', op: 'eq', value: 'sold' }] }), 'bad_request');
    await expectCode(() => normalizeQuery(c, { filters: [{ field: 'state', op: 'in', value: ['lost'] }] }), 'bad_request');
    await expectCode(() => normalizeQuery(c, { filters: [{ field: 'price', op: 'range', value: {} }] }), 'bad_request');
    await expectCode(() => normalizeQuery(c, { filters: [{ field: 'online', op: 'eq', value: 'yes' as unknown as boolean }] }), 'bad_request');
    await expectCode(() => normalizeQuery(c, { sort: [{ field: 'pieces', dir: 'asc' }] }), 'bad_request');
    await expectCode(() => normalizeQuery(c, { limit: 0 }), 'bad_request');
    const suppliers = validateSchema(recordsSchema).collections.find((x) => x.key === 'suppliers') as RecordCollectionDef;
    await expectCode(() => normalizeQuery(suppliers, { search: 'acme' }), 'bad_request');
  });
});

describe('record operations (mosto-cms/2)', () => {
  it('describe and listEditableFields announce record collections and what the caller may do', () => {
    const { cms } = recordsSetup({ principal: contributor });
    const d = cms.describe();
    expect(d.protocol).toBe('mosto-cms/2');
    expect(d.schemaVersion).toBe(2);
    expect(d.operations).toEqual(expect.arrayContaining(['queryEntries', 'getEntry', 'createEntry', 'updateEntry', 'deleteEntry', 'entryHistory']));
    expect(d.capabilities.records).toBe(true);
    expect(d.access.roles).toEqual(['contributor']);
    expect(d.collections.map((c) => [c.key, c.storage])).toEqual([
      ['pages', 'file'],
      ['suppliers', 'records'],
      ['products', 'records'],
    ]);
    expect(d.collections[2]?.capabilities).toEqual({ query: true, create: true, update: true, delete: false, history: true, permissions: true, bulkUpdate: true, bulkDelete: false, media: false });
    const info = cms.listEditableFields({ collection: 'products' })[0];
    expect(info).toMatchObject({ key: 'products', storage: 'records', type: 'list', titleField: '{locale}.name', status: { field: 'online' } });
    expect(info && 'list' in info ? info.list.pageSize : null).toBe(2);
  });

  it('queryEntries: fenced values, titles, cursor pages, total, per-row rights', async () => {
    const { cms } = recordsSetup({ principal: contributor });
    const first = await cms.queryEntries({ collection: 'products', locale: 'it', withTotal: true, withPermissions: true });
    expect(first.entries.map((e) => [e.id, e.title])).toEqual([
      ['p1', 'Lampada blu'],
      ['p2', 'Red chair'], // no Italian name: the first text field
    ]);
    expect(first.total).toBe(3);
    expect(first.entries[0]?.values).not.toHaveProperty('secretColumn');
    expect(first.entries[0]?.can).toEqual({ update: true, remove: false });
    expect(first.entries[1]?.can).toEqual({ update: false, remove: false });
    const second = await cms.queryEntries({ collection: 'products', cursor: first.next as string });
    expect(second.entries.map((e) => e.id)).toEqual(['p3']);
    expect(second.next).toBeUndefined();
    const filtered = await cms.queryEntries({ collection: 'products', search: 'SOFA', filters: [{ field: 'online', op: 'eq', value: false }] });
    expect(filtered.entries.map((e) => e.id)).toEqual(['p3']);
  });

  it('getEntry: not_found for an unknown id', async () => {
    const { cms } = recordsSetup();
    expect((await cms.getEntry({ collection: 'products', id: 'p2' })).values.price).toBe(180);
    await expectCode(cms.getEntry({ collection: 'products', id: 'p9' }), 'not_found');
  });

  it('createEntry: validated, saved, read back, revalidated', async () => {
    const { cms, records, events } = recordsSetup();
    await expectCode(cms.createEntry({ collection: 'products', values: { price: 10 } }), 'validation_failed');
    expect(records.calls.create).toBe(0);
    const res = await cms.createEntry({ collection: 'products', values: { 'en.name': 'Tiny stool', price: 99, state: 'available', online: false } });
    expect(res.id).toBe('products-1');
    expect(res.entry?.values).toMatchObject({ 'en.name': 'Tiny stool', price: 99 });
    expect(res.entry?.revision).toBe(res.revision);
    expect(events).toEqual([{ op: 'createEntry', collection: 'products', ids: ['products-1'] }]);
  });

  it('updateEntry: optimistic locking, and a write the store refuses is reported, never saved', async () => {
    const { cms, records, events } = recordsSetup({ principal: contributor });
    const p1 = await cms.getEntry({ collection: 'products', id: 'p1' });
    const saved = await cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 260 }, baseRevision: p1.revision });
    expect(saved.revision).not.toBe(p1.revision);
    await expectCode(cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 1 }, baseRevision: p1.revision }), 'conflict');
    const p2 = await cms.getEntry({ collection: 'products', id: 'p2' });
    await expectCode(cms.updateEntry({ collection: 'products', id: 'p2', values: { price: 1 }, baseRevision: p2.revision }), 'forbidden');
    expect(records.rows('products').find((r) => r.id === 'p2')?.values.price).toBe(180);
    expect(events).toEqual([{ op: 'updateEntry', collection: 'products', ids: ['p1'] }]);
    await expectCode(cms.updateEntry({ collection: 'products', id: 'p1', values: {} }), 'bad_request');
  });

  it('deleteEntry: by role; AI never deletes, whatever its scope', async () => {
    const { cms: asAgent } = recordsSetup({ principal: contributor });
    const role = await expectCode(asAgent.deleteEntry({ collection: 'products', id: 'p1' }), 'forbidden');
    expect(role.details?.reason).toBe('role');
    const { cms, records, events } = recordsSetup();
    expect(await cms.deleteEntry({ collection: 'products', id: 'p3' })).toEqual({ id: 'p3', deleted: true });
    expect(events).toEqual([{ op: 'deleteEntry', collection: 'products', ids: ['p3'] }]);
    await expectCode(cms.deleteEntry({ collection: 'products', id: 'p3' }), 'not_found');
    const ai = recordsSetup({ principal: { ...editor, onBehalfOf: editor.email }, access: { write: true, actor: 'ai' } });
    const refused = await expectCode(ai.cms.deleteEntry({ collection: 'products', id: 'p1' }), 'forbidden');
    expect(refused.details?.reason).toBe('ai_cannot_delete');
    expect(ai.cms.describe().collections.find((c) => c.key === 'products')?.capabilities?.delete).toBe(false);
    expect(ai.records.calls.remove).toBe(0);
    expect(records.calls.remove).toBe(2);
  });

  it('AI writes: onBehalfOf and baseRevision required, ai.locked fields refused', async () => {
    const anonymous = recordsSetup({ access: { write: true, actor: 'ai' } });
    const why = await expectCode(anonymous.cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 1 } }), 'forbidden');
    expect(why.details?.reason).toBe('ai_needs_on_behalf_of');
    const { cms, records } = recordsSetup({ principal: { ...editor, onBehalfOf: 'editor@example.test' }, access: { write: true, actor: 'ai' } });
    await expectCode(cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 1 } }), 'bad_request');
    const p1 = await cms.getEntry({ collection: 'products', id: 'p1' });
    await expectCode(cms.updateEntry({ collection: 'products', id: 'p1', values: { internalCode: 'Z' }, baseRevision: p1.revision }), 'field_not_editable');
    expect(records.calls.update).toBe(0);
    await cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 255 }, baseRevision: p1.revision });
    const h = await cms.entryHistory({ collection: 'products', id: 'p1' });
    expect(h.entries[0]?.actor).toMatchObject({ ai: true, onBehalfOf: 'editor@example.test', id: 'u-editor' });
    expect(h.entries[0]?.changes).toEqual([{ path: 'price', before: 250, after: 255 }]);
  });

  it('scope and roles: read-only key, collections outside the scope, roles that may not read', async () => {
    const ro = recordsSetup({ access: { write: false } });
    await expectCode(ro.cms.createEntry({ collection: 'products', values: { 'en.name': 'x' } }), 'forbidden');
    const scoped = recordsSetup({ access: { collections: ['pages'] } });
    await expectCode(scoped.cms.queryEntries({ collection: 'products' }), 'forbidden');
    expect(scoped.cms.describe().collections.map((c) => c.key)).toEqual(['pages']);
    const guest = recordsSetup({ principal: { ...editor, roles: ['guest'] } });
    await expectCode(guest.cms.queryEntries({ collection: 'products' }), 'forbidden');
    expect(guest.cms.describe().collections.map((c) => c.key)).toEqual(['pages', 'suppliers']);
  });

  it('file operations on record collections (and the reverse) are unsupported', async () => {
    const { cms } = recordsSetup();
    await expectCode(cms.listEntries({ collection: 'products' }), 'unsupported');
    await expectCode(cms.getField({ collection: 'products', id: 'p1', path: 'price' }), 'unsupported');
    await expectCode(cms.publish({ changes: [{ collection: 'products', id: 'p1', path: 'price', value: '1' }] }), 'unsupported');
    await expectCode(cms.queryEntries({ collection: 'pages' }), 'unsupported');
  });

  it('a failing revalidate hook does not turn a saved write into an error', async () => {
    const { cms } = recordsSetup({ revalidate: () => Promise.reject(new Error('cache down')) });
    const res = await cms.updateEntry({ collection: 'products', id: 'p2', values: { pieces: 3 } });
    expect(res.entry?.values.pieces).toBe(3);
  });

  it('adapter failures: invalid answers and plain errors become internal', async () => {
    const broken: RecordAdapter = {
      name: 'broken',
      query: async () => ({ entries: [{ id: 'x', values: {}, revision: '' }] }),
      get: async () => {
        throw new Error('connection reset');
      },
      create: async () => ({ id: '', revision: 'r' }),
      update: async () => ({}) as { revision: string },
      remove: async () => undefined,
    };
    const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records: broken, principal: editor });
    await expectCode(cms.queryEntries({ collection: 'suppliers' }), 'internal');
    await expectCode(cms.getEntry({ collection: 'suppliers', id: 'x' }), 'internal');
    await expectCode(cms.createEntry({ collection: 'suppliers', values: { name: 'x' } }), 'internal');
    await expectCode(cms.updateEntry({ collection: 'suppliers', id: 'x', values: { name: 'x' } }), 'internal');
  });
});

it('entryHistory keeps only declared fields', async () => {
  const records = createMemoryRecordAdapter({ rows: { products: productRows } });
  records.history = async () => [
    { date: '2026-01-01T00:00:00.000Z', op: 'update', actor: { id: 'x' }, changes: [{ path: 'price', before: 1, after: 2 }, { path: 'secretColumn', before: 'a', after: 'b' }] },
  ];
  const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor });
  expect((await cms.entryHistory({ collection: 'products', id: 'p1' })).entries[0]?.changes).toEqual([{ path: 'price', before: 1, after: 2 }]);
});

describe('version negotiation', () => {
  it('picks mosto-cms/2 only when the client offers it', () => {
    expect(negotiateProtocol(undefined)).toBe('mosto-cms/1');
    expect(negotiateProtocol('')).toBe('mosto-cms/1');
    expect(negotiateProtocol('mosto-cms/3')).toBe('mosto-cms/1');
    expect(negotiateProtocol('mosto-cms/2')).toBe('mosto-cms/2');
    expect(negotiateProtocol(' Mosto-CMS/2 , mosto-cms/1')).toBe('mosto-cms/2');
  });

  it('a v1 client never sees record collections or record operations', async () => {
    const { cms } = recordsSetup({ protocol: 'mosto-cms/1' });
    expect(cms.describe().collections.map((c) => c.key)).toEqual(['pages']);
    expect(cms.describe().schemaVersion).toBe(1);
    expect(cms.listEditableFields().map((c) => c.key)).toEqual(['pages']);
    await expectCode(cms.queryEntries({ collection: 'products' }), 'not_found');
    const out = await handleRequest(cms, { op: 'queryEntries', input: { collection: 'products' } });
    expect(out).toEqual({
      status: 400,
      body: { ok: false, protocol: 'mosto-cms/1', error: { code: 'bad_request', message: 'unknown op "queryEntries"', details: { operations: [...OPERATIONS] } } },
    });
    expect((await handleRequest(cms, { op: 'listEntries', input: { collection: 'products' } })).body).toMatchObject({ error: { code: 'not_found' } });
  });

  it('without a record adapter, record collections are hidden from v2 clients too', () => {
    const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2' });
    expect(cms.describe().collections.map((c) => c.key)).toEqual(['pages']);
    expect(cms.describe().capabilities.records).toBe(false);
  });

  it('the v2 envelope carries mosto-cms/2 and parses record inputs', async () => {
    const { cms } = recordsSetup();
    const res = await handleRequest(cms, {
      op: 'queryEntries',
      input: { collection: 'products', filters: [{ field: 'state', op: 'in', value: ['reserved'] }], sort: [{ field: 'price', dir: 'asc' }] },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, protocol: 'mosto-cms/2', result: { entries: [{ id: 'p2' }] } });
    expect((await handleRequest(cms, { op: 'createEntry', input: { collection: 'products', values: 'x' } })).status).toBe(400);
    expect((await handleRequest(cms, { op: 'getEntry', input: { collection: 'products' } })).status).toBe(400);
    const bad = await handleRequest(cms, { op: 'updateEntry', input: { collection: 'products', id: 'p1', values: { pieces: 99 } } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ ok: false, error: { code: 'validation_failed', details: { issues: [{ path: 'pieces', code: 'max' }] } } });
  });
});

it('the memory record adapter keeps unreadable rows invisible', async () => {
  const records = createMemoryRecordAdapter({
    rows: { products: productRows },
    canRead: (_c, row) => row.values.online === true,
  });
  const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor });
  expect((await cms.queryEntries({ collection: 'products', limit: 10 })).entries.map((e) => e.id)).toEqual(['p1', 'p2']);
  await expectCode(cms.getEntry({ collection: 'products', id: 'p3' }), 'not_found');
  await expectCode(cms.updateEntry({ collection: 'products', id: 'p3', values: { pieces: 2 } }), 'not_found');
});

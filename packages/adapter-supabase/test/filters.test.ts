import { describe, expect, it } from 'vitest';
import { containsPattern, quoteValue } from '../src/index.js';
import { keysetFilter } from '../src/postgrest.js';
import { ctxOf, products, shopAdapter, shopDb, uuid } from './helpers.js';

// Hostile input lands only in value positions, quoted or verbatim, and means
// exactly what the editor typed. The fake parses the PostgREST grammar.
const HOSTILE = [
  'a,b',
  'x)y',
  '(paren)',
  'say "hi"',
  "it's",
  'back\\slash',
  '100%',
  'a_b',
  'star*',
  'x),id.not.is.null,name.ilike.(',
  'name.eq.1',
  'or(a.eq.1)',
  '%_\\*"(),.:',
];

const rows = HOSTILE.map((name, i) => ({ id: uuid(i + 1), name, sku: name, notes: `note ${i}`, owner_id: 'user-1' }));
const decoys = [
  { id: uuid(100), name: '1000', sku: 'decoy-1', owner_id: 'user-1' },
  { id: uuid(101), name: 'axb', sku: 'decoy-2', owner_id: 'user-1' },
  { id: uuid(102), name: 'starX', sku: 'decoy-3', owner_id: 'user-1' },
  { id: uuid(103), name: 'plain', sku: 'decoy-4', notes: 'nothing', owner_id: 'user-1' },
];

function setup() {
  const db = shopDb([...rows, ...decoys]);
  return { db, ...shopAdapter(db) };
}

const q = (extra: object) => ({ filters: [], sort: [{ field: 'name' as const, dir: 'asc' as const }], limit: 200, ...extra });

describe('quoting and escaping', () => {
  it('quoteValue wraps in double quotes and escapes backslash and quote', () => {
    expect(quoteValue('a,b')).toBe('"a,b"');
    expect(quoteValue('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteValue('back\\slash')).toBe('"back\\\\slash"');
    expect(quoteValue(12.5)).toBe('"12.5"');
  });

  it('containsPattern escapes LIKE wildcards and turns * into one-character _', () => {
    expect(containsPattern('100%')).toBe('%100\\%%');
    expect(containsPattern('a_b')).toBe('%a\\_b%');
    expect(containsPattern('x\\y')).toBe('%x\\\\y%');
    expect(containsPattern('star*')).toBe('%star_%');
  });

  it('keysetFilter quotes every value', () => {
    expect(keysetFilter([{ column: 'name', dir: 'asc' }], 'id', ['a,b)"'], 'x')).toBe(
      'name.gt."a,b)\\"",name.is.null,and(name.eq."a,b)\\"",id.gt."x")',
    );
  });
});

describe('search with hostile text (two search columns: an or() tree)', () => {
  it.each(HOSTILE)('finds exactly the rows containing %j', async (text) => {
    const { adapter } = setup();
    const res = await adapter.query(products, q({ search: text }), ctxOf());
    const expected = [...rows, ...decoys].filter((r) => r.name.toLowerCase().includes(text.toLowerCase()) || ((r as { notes?: string }).notes ?? '').toLowerCase().includes(text.toLowerCase()));
    // A typed * matches any one character, so a row with any char there may also match; never fewer rows.
    const got = res.entries.map((e) => e.values.name).sort();
    for (const r of expected) expect(got).toContain(r.name);
    if (!text.includes('*')) expect(got).toEqual(expected.map((r) => r.name).sort());
  });

  it('% and _ are literal', async () => {
    const { adapter } = setup();
    expect((await adapter.query(products, q({ search: '100%' }), ctxOf())).entries.map((e) => e.values.name)).toEqual(['100%']);
    expect((await adapter.query(products, q({ search: 'a_b' }), ctxOf())).entries.map((e) => e.values.name)).toEqual(['a_b']);
  });

  it('a filter-looking search cannot widen the query', async () => {
    const { adapter, db } = setup();
    const res = await adapter.query(products, q({ search: 'x),id.not.is.null,name.ilike.(' }), ctxOf());
    expect(res.entries.map((e) => e.values.name)).toEqual(['x),id.not.is.null,name.ilike.(']);
    const params = db.requests.at(-1)!.params;
    expect(params.filter(([k]) => k === 'or')).toHaveLength(1);
    expect(params.find(([k]) => k === 'store_id')).toEqual(['store_id', 'eq.s1']);
  });

  it('one search column uses ilike with the pattern as the whole value', async () => {
    const db = shopDb([...rows, ...decoys]);
    const { adapter } = shopAdapter(db, {
      collections: { products: { table: 'products', scope: () => ({ store_id: 's1' }), search: ['name'], columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' } }, suppliers: { table: 'suppliers' } },
    } as never);
    const res = await adapter.query(products, q({ search: 'say "hi"' }), ctxOf());
    expect(res.entries.map((e) => e.values.name)).toEqual(['say "hi"']);
    expect(db.requests.at(-1)!.params).toContainEqual(['name', 'ilike.%say "hi"%']);
  });
});

describe('filters with hostile values', () => {
  it.each(HOSTILE)('eq %j matches exactly that row', async (value) => {
    const { adapter } = setup();
    const res = await adapter.query(products, q({ filters: [{ field: 'sku', op: 'eq', value }] }), ctxOf());
    expect(res.entries.map((e) => e.values.sku)).toEqual([value]);
  });

  it('in with every hostile value at once matches exactly those rows', async () => {
    const { adapter } = setup();
    const res = await adapter.query(products, q({ filters: [{ field: 'sku', op: 'in', value: HOSTILE }] }), ctxOf());
    expect(res.entries.map((e) => e.values.sku).sort()).toEqual([...HOSTILE].sort());
  });

  it('eq null is "is empty"; numbers, booleans, dates and relations are typed filters', async () => {
    const db = shopDb([
      { id: uuid(1), name: 'A', price: 10, is_live: true, launched_on: '2025-01-01', supplier_id: uuid(901), owner_id: 'u' },
      { id: uuid(2), name: 'B', price: 20.5, is_live: false, launched_on: '2025-06-01', owner_id: 'u' },
      { id: uuid(3), name: 'C', price: null, is_live: null, owner_id: 'u' },
    ]);
    const { adapter } = shopAdapter(db);
    const names = async (filters: object[]) => (await adapter.query(products, q({ filters }), ctxOf())).entries.map((e) => e.values.name);
    expect(await names([{ field: 'live', op: 'eq', value: null }])).toEqual(['C']);
    expect(await names([{ field: 'live', op: 'eq', value: false }])).toEqual(['B']);
    expect(await names([{ field: 'price', op: 'range', value: { min: 10, max: 20.5 } }])).toEqual(['A', 'B']);
    expect(await names([{ field: 'price', op: 'range', value: { min: 10.01 } }])).toEqual(['B']);
    expect(await names([{ field: 'launchedOn', op: 'range', value: { max: '2025-03-01' } }])).toEqual(['A']);
    expect(await names([{ field: 'supplier', op: 'eq', value: uuid(901) }])).toEqual(['A']);
    // A relation id that is not a uuid: the database refuses it; the caller gets a typed error, no database text.
    await expect(adapter.query(products, q({ filters: [{ field: 'supplier', op: 'eq', value: 'not-a-uuid' }] }), ctxOf())).rejects.toMatchObject({
      code: 'bad_request',
      message: 'a value was refused by the database',
    });
  });

  it('values are coerced by kind on the way out', async () => {
    const db = shopDb([{ id: uuid(1), name: 'A', price: 9.99, rank: 3, is_live: true, launched_on: '2025-01-02', tags: ['x', 'y'], supplier_id: uuid(901), owner_id: 'u' }]);
    const { adapter } = shopAdapter(db);
    const e = (await adapter.get(products, uuid(1), ctxOf()))!;
    expect(e.values).toMatchObject({ name: 'A', price: 9.99, rank: 3, live: true, launchedOn: '2025-01-02', tags: ['x', 'y'], supplier: uuid(901), notes: null, sku: null });
    expect(e.values.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/);
    expect(e.revision).toBe(e.values.updatedAt);
  });
});

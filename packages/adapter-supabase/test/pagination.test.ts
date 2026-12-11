import { describe, expect, it } from 'vitest';
import type { Sort } from '@mosto-cms/core';
import { allPages, ctxOf, products, shopAdapter, shopDb, uuid } from './helpers.js';

// Deterministic pseudo-random rows with ties and nulls in every sort column.
function rows(n: number) {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  return Array.from({ length: n }, (_, i) => ({
    id: uuid(i + 1),
    name: ['Alpha', 'beta', 'Gamma', 'delta', 'Alpha'][Math.floor(rnd() * 5)] as string,
    price: rnd() < 0.2 ? null : Math.floor(rnd() * 5) * 2.5,
    rank: rnd() < 0.3 ? null : Math.floor(rnd() * 3),
    is_live: rnd() < 0.2 ? null : rnd() < 0.5,
    launched_on: rnd() < 0.25 ? null : `2025-0${1 + Math.floor(rnd() * 3)}-1${Math.floor(rnd() * 3)}`,
    owner_id: 'user-1',
  }));
}

const SORTS: Sort[][] = [
  [{ field: 'name', dir: 'asc' }],
  [{ field: 'price', dir: 'asc' }],
  [{ field: 'price', dir: 'desc' }],
  [{ field: 'rank', dir: 'desc' }, { field: 'price', dir: 'asc' }],
  [{ field: 'live', dir: 'asc' }, { field: 'launchedOn', dir: 'desc' }, { field: 'name', dir: 'asc' }],
  [],
];

describe('keyset cursor', () => {
  it.each(SORTS.map((s) => [JSON.stringify(s), s] as const))('visits every row once, in the full order: %s', async (_name, sort) => {
    const db = shopDb(rows(40));
    const { adapter } = shopAdapter(db);
    const full = (await adapter.query(products, { filters: [], sort, limit: 200 }, ctxOf())).entries.map((e) => e.id);
    expect(full).toHaveLength(40);
    for (const limit of [1, 3, 7, 40]) {
      expect(await allPages(adapter, { sort, limit })).toEqual(full);
    }
  });

  it('is stable when rows are inserted before the cursor or the last row is deleted between pages', async () => {
    const db = shopDb(rows(20));
    const { adapter } = shopAdapter(db);
    const sort: Sort[] = [{ field: 'price', dir: 'asc' }];
    const before = (await adapter.query(products, { filters: [], sort, limit: 200 }, ctxOf())).entries.map((e) => e.id);
    let inserted = 0;
    const seen = await allPages(adapter, { sort, limit: 4 }, async (page) => {
      // An entry sorting first appears, and the next row we would have shown is deleted.
      await adapter.create(products, { name: `New ${page}`, price: -1 }, ctxOf());
      inserted++;
      if (page === 1) {
        const next = before[(page + 1) * 4] as string;
        await adapter.remove(products, next, ctxOf());
        before.splice(before.indexOf(next), 1);
      }
    });
    expect(inserted).toBeGreaterThan(2);
    expect(new Set(seen).size).toBe(seen.length); // no duplicates (an offset cursor would repeat rows here)
    expect(seen).toEqual(before); // every pre-existing row still there, once, in order; new rows sort before the cursor
  });

  it('total counts every match on every page (n before the cursor + the rest)', async () => {
    const db = shopDb(rows(25));
    const { adapter } = shopAdapter(db);
    const filters = [{ field: 'price', op: 'range' as const, value: { min: 2.5 } }];
    const all = (await adapter.query(products, { filters, sort: [], limit: 200 }, ctxOf())).entries.length;
    let res = await adapter.query(products, { filters, sort: [], limit: 4, withTotal: true }, ctxOf());
    expect(res.total).toBe(all);
    res = await adapter.query(products, { filters, sort: [], limit: 4, withTotal: true, cursor: res.next! }, ctxOf());
    expect(res.total).toBe(all);
  });

  it('count: false never counts', async () => {
    const db = shopDb(rows(5));
    const { adapter } = shopAdapter(db, {
      collections: { products: { table: 'products', count: false, scope: () => ({ store_id: 's1' }), columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' } }, suppliers: { table: 'suppliers' } },
    } as never);
    expect((await adapter.query(products, { filters: [], sort: [], limit: 2, withTotal: true }, ctxOf())).total).toBeUndefined();
  });

  it('refuses a cursor of another sort, a tampered cursor, and garbage', async () => {
    const db = shopDb(rows(10));
    const { adapter } = shopAdapter(db);
    const first = await adapter.query(products, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 3 }, ctxOf());
    const other = { filters: [], sort: [{ field: 'price' as const, dir: 'asc' as const }], limit: 3 };
    await expect(adapter.query(products, { ...other, cursor: first.next! }, ctxOf())).rejects.toMatchObject({ code: 'bad_request' });
    for (const cursor of ['x', 'c!!!', `c${Buffer.from('{"v":1}').toString('base64url')}`, `c${Buffer.from('not json').toString('base64url')}`]) {
      await expect(adapter.query(products, { ...other, cursor }, ctxOf())).rejects.toMatchObject({ code: 'bad_request' });
    }
    const decoded = JSON.parse(Buffer.from(first.next!.slice(1), 'base64url').toString());
    expect(decoded.s).toBe('name:asc,#id:asc'); // field names only: a cursor says nothing about the table
    const tampered = `c${Buffer.from(JSON.stringify({ ...decoded, k: [{ x: 1 }] })).toString('base64url')}`;
    await expect(adapter.query(products, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 3, cursor: tampered }, ctxOf())).rejects.toMatchObject({ code: 'bad_request' });
    // A hostile value in a well-formed cursor is just a value.
    const hostile = `c${Buffer.from(JSON.stringify({ ...decoded, k: ['a",id.not.is.null,name.eq."'] })).toString('base64url')}`;
    await expect(adapter.query(products, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 3, cursor: hostile }, ctxOf())).resolves.toBeDefined();
  });

  it('falls back to an offset cursor when sort values are too long for a cursor', async () => {
    const long = (c: string) => c.repeat(1600);
    const db = shopDb(['a', 'b', 'c', 'd', 'e'].map((c, i) => ({ id: uuid(i + 1), name: long(c), owner_id: 'u' })));
    const { adapter } = shopAdapter(db);
    const first = await adapter.query(products, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 2 }, ctxOf());
    expect(first.next!.length).toBeLessThanOrEqual(2048);
    expect(JSON.parse(Buffer.from(first.next!.slice(1), 'base64url').toString())).toEqual({ v: 1, s: 'name:asc,#id:asc', n: 2 });
    expect(await allPages(adapter, { sort: [{ field: 'name', dir: 'asc' }], limit: 2 })).toEqual([1, 2, 3, 4, 5].map(uuid));
  });
});

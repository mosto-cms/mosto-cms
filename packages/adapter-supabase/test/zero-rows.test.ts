import { describe, expect, it } from 'vitest';
import { createCms, createMemoryAdapter, CmsError } from '@mosto-cms/core';
import { ctxOf, products, shopAdapter, shopDb, shopSchema, uuid } from './helpers.js';

const seed = () => [
  { id: uuid(1), name: 'Mine', owner_id: 'user-1', price: 5 },
  { id: uuid(2), name: 'Theirs', owner_id: 'user-2', price: 7 },
];
const contributor = (id = 'user-1') => ctxOf(id, ['contributor']);

async function reject(p: Promise<unknown>): Promise<CmsError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(CmsError);
    return err as CmsError;
  }
  throw new Error('expected a rejection: a refused write must never look saved');
}

describe('the zero-row rule', () => {
  it('RLS refuses an UPDATE silently (zero rows, no error): the adapter says forbidden, never saved', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db);
    const before = db.rows('products').find((r) => r.id === uuid(2))!;
    const e = await adapter.get(products, uuid(2), contributor());
    const err = await reject(adapter.update(products, uuid(2), { price: 1 }, { ...contributor(), baseRevision: e!.revision }));
    expect(err.code).toBe('forbidden');
    const after = db.rows('products').find((r) => r.id === uuid(2))!;
    expect(after).toEqual(before);
    // The PATCH came back with zero rows and no error, then a read-back explained it.
    const [patch, probe] = db.requests.slice(-2);
    expect(patch!.method).toBe('PATCH');
    expect(probe!.method).toBe('GET');
    expect(probe!.params).toContainEqual(['store_id', 'eq.s1']);
  });

  it('a moved revision on a visible row is a conflict', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db);
    const first = await adapter.get(products, uuid(1), ctxOf());
    await adapter.update(products, uuid(1), { price: 6 }, { ...ctxOf(), baseRevision: first!.revision });
    const err = await reject(adapter.update(products, uuid(1), { price: 9 }, { ...ctxOf(), baseRevision: first!.revision }));
    expect(err.code).toBe('conflict');
    expect(err.details).toMatchObject({ id: uuid(1), expected: first!.revision });
    expect(db.rows('products').find((r) => r.id === uuid(1))!.price).toBe(6);
  });

  it('a row outside the scope, an unknown id or a malformed id is not_found (and nothing changes)', async () => {
    const db = shopDb([...seed(), { id: uuid(3), store_id: 's2', name: 'Other store', owner_id: 'user-1' }]);
    const { adapter } = shopAdapter(db);
    expect((await reject(adapter.update(products, uuid(3), { name: 'x' }, ctxOf()))).code).toBe('not_found');
    expect((await reject(adapter.update(products, uuid(99), { name: 'x' }, ctxOf()))).code).toBe('not_found');
    expect((await reject(adapter.update(products, 'not-a-uuid', { name: 'x' }, ctxOf()))).code).toBe('not_found');
    expect((await reject(adapter.remove(products, uuid(3), ctxOf()))).code).toBe('not_found');
    expect((await reject(adapter.remove(products, 'not-a-uuid', ctxOf()))).code).toBe('not_found');
    expect(await adapter.get(products, uuid(3), ctxOf())).toBeNull();
    expect(await adapter.get(products, 'not-a-uuid', ctxOf())).toBeNull();
    expect(db.rows('products').find((r) => r.id === uuid(3))!.name).toBe('Other store');
  });

  it('a malformed baseRevision on a visible row is a conflict', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db);
    expect((await reject(adapter.update(products, uuid(1), { name: 'x' }, { ...ctxOf(), baseRevision: 'yesterday' }))).code).toBe('conflict');
  });

  it('DELETE: refused → forbidden, stale → conflict, done → gone', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db);
    expect((await reject(adapter.remove(products, uuid(2), contributor()))).code).toBe('forbidden');
    const mine = await adapter.get(products, uuid(1), ctxOf());
    await adapter.update(products, uuid(1), { price: 8 }, ctxOf());
    expect((await reject(adapter.remove(products, uuid(1), { ...contributor(), baseRevision: mine!.revision }))).code).toBe('conflict');
    await adapter.remove(products, uuid(1), contributor());
    expect(db.rows('products').map((r) => r.id)).toEqual([uuid(2)]);
  });

  it('an RLS refusal that is an error (INSERT, or an UPDATE whose new row fails WITH CHECK) is forbidden, with no database text', async () => {
    const db = shopDb(seed(), {
      rls: { select: () => true, insert: () => false, update: () => true, updateCheck: (row) => Number(row.price ?? 0) <= 100, delete: () => true },
    });
    const { adapter, errors } = shopAdapter(db);
    const create = await reject(adapter.create(products, { name: 'New' }, ctxOf()));
    const update = await reject(adapter.update(products, uuid(1), { price: 500 }, ctxOf()));
    for (const err of [create, update]) {
      expect(err.code).toBe('forbidden');
      expect(err.message).not.toMatch(/row-level security|violates|policy/);
    }
    expect(db.rows('products').find((r) => r.id === uuid(1))!.price).toBe(5);
    expect(errors.map((e) => (e.error as { code?: string }).code)).toEqual(['42501', '42501']);
  });
});

describe('scope', () => {
  it('create injects the scope (over defaults); values win over defaults', async () => {
    const db = shopDb([]);
    const { adapter } = shopAdapter(db, {
      collections: {
        products: {
          table: 'products',
          scope: () => ({ store_id: 's1', owner_id: 'user-1' }),
          defaults: { state: 'draft', store_id: 'ignored', price: 1 },
          columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
        },
        suppliers: { table: 'suppliers' },
      },
    } as never);
    const res = await adapter.create(products, { name: 'New', price: 3 }, ctxOf());
    const row = db.rows('products')[0]!;
    expect(row).toMatchObject({ id: res.id, store_id: 's1', owner_id: 'user-1', state: 'draft', price: 3, name: 'New' });
    expect(res.revision).toBe(row.updated_at);
  });

  it('a write may not move an entry out of the scope', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db, {
      collections: {
        products: {
          table: 'products',
          scope: () => ({ store_id: 's1', sku: 'locked' }),
          columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
        },
        suppliers: { table: 'suppliers' },
      },
    } as never);
    expect((await reject(adapter.update(products, uuid(1), { sku: 'free' }, ctxOf()))).code).toBe('forbidden');
    expect((await reject(adapter.create(products, { name: 'x', sku: 'free' }, ctxOf()))).code).toBe('forbidden');
    expect(db.rows('products')).toHaveLength(2);
  });

  it('a scope function that throws a CmsError refuses the caller; a bad scope value is a misconfiguration', async () => {
    const db = shopDb(seed());
    const refuse = shopAdapter(db, {
      collections: {
        products: { table: 'products', scope: () => { throw new CmsError('forbidden', 'not a member of this store'); }, columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' } },
        suppliers: { table: 'suppliers' },
      },
    } as never);
    await expect(refuse.adapter.query(products, { filters: [], sort: [], limit: 5 }, ctxOf())).rejects.toMatchObject({ code: 'forbidden', message: 'not a member of this store' });
    const broken = shopAdapter(db, {
      collections: {
        products: { table: 'products', scope: () => ({ store_id: null }), columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' } },
        suppliers: { table: 'suppliers' },
      },
    } as never);
    await expect(broken.adapter.get(products, uuid(1), ctxOf())).rejects.toMatchObject({ code: 'internal', message: 'the record adapter is misconfigured' });
    expect(broken.errors).toHaveLength(1);
  });
});

describe('through the core', () => {
  it('createCms + the adapter: query with titles, update with readBack, delete', async () => {
    const db = shopDb(seed());
    const { adapter } = shopAdapter(db);
    const cms = createCms({ schema: shopSchema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2', records: adapter, principal: { ...ctxOf().principal } });
    const list = await cms.queryEntries({ collection: 'products', withTotal: true });
    expect(list.entries.map((e) => e.title)).toEqual(['Mine', 'Theirs']);
    expect(list.total).toBe(2);
    const saved = await cms.updateEntry({ collection: 'products', id: uuid(1), values: { price: 12.5 }, baseRevision: list.entries[0]!.revision });
    expect(saved.entry?.values.price).toBe(12.5);
    await expect(cms.updateEntry({ collection: 'products', id: uuid(1), values: { updatedAt: '2026-01-01T00:00:00Z' } })).rejects.toMatchObject({ code: 'field_not_editable' });
    expect(await cms.deleteEntry({ collection: 'products', id: uuid(2) })).toEqual({ id: uuid(2), deleted: true });
  });
});

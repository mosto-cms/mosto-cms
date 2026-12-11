import { describe, expect, it } from 'vitest';
import type { Ctx } from '@mosto-cms/core';
import { ctxOf, products, shopAdapter, shopDb, suppliers, uuid } from './helpers.js';

const SECRET_TEXT = 'relation "products" column "sku" internal detail 1234';

describe('store errors become typed codes; the database text stays server-side', () => {
  const cases: Array<[string, { code: string; details?: string | null; message?: string }, 'create' | 'update' | 'remove' | 'query', string, object?]> = [
    ['unique on a mapped column', { code: '23505', details: 'Key (sku)=(A-1) already exists.' }, 'create', 'validation_failed', { issues: [{ path: 'sku', code: 'unique', message: 'is already used by another entry' }] }],
    ['unique on a composite key led by the scope column', { code: '23505', details: 'Key (store_id, sku)=(s1, A-1) already exists.' }, 'update', 'validation_failed', { issues: [{ path: 'sku', code: 'unique', message: 'is already used by another entry' }] }],
    ['unique on unmapped columns', { code: '23505', details: 'Key (store_id, legacy_code)=(s1, x) already exists.' }, 'create', 'conflict', { reason: 'unique' }],
    ['unique, Supabase style (details hidden): field from the constraint name', { code: '23505', details: null, message: 'duplicate key value violates unique constraint "products_store_id_sku_key"' }, 'update', 'validation_failed', { issues: [{ path: 'sku', code: 'unique', message: 'is already used by another entry' }] }],
    ['unique, Supabase style, unknown constraint name', { code: '23505', details: null, message: 'duplicate key value violates unique constraint "uq_legacy"' }, 'create', 'conflict', { reason: 'unique' }],
    ['foreign key, Supabase style (details hidden): field from the constraint name', { code: '23503', details: 'Key is not present in table "suppliers".', message: 'insert or update on table "products" violates foreign key constraint "products_supplier_id_fkey"' }, 'update', 'validation_failed', { issues: [{ path: 'supplier', code: 'option', message: 'points to an entry that does not exist' }] }],
    ['foreign key on a relation', { code: '23503', details: 'Key (supplier_id)=(x) is not present in table "suppliers".' }, 'update', 'validation_failed', { issues: [{ path: 'supplier', code: 'option', message: 'points to an entry that does not exist' }] }],
    ['foreign key on delete', { code: '23503', details: 'Key (id)=(x) is still referenced from table "orders".' }, 'remove', 'conflict', { reason: 'referenced' }],
    ['not null', { code: '23502', message: 'null value in column "name" of relation "products" violates not-null constraint' }, 'create', 'validation_failed', { issues: [{ path: 'name', code: 'required', message: 'is required' }] }],
    ['check', { code: '23514' }, 'update', 'bad_request'],
    ['RLS error', { code: '42501' }, 'update', 'forbidden'],
    ['expired JWT', { code: 'PGRST301' }, 'query', 'unauthorized'],
    ['serialization', { code: '40001' }, 'update', 'conflict', { reason: 'retry' }],
    ['timeout', { code: '57014' }, 'query', 'internal'],
    ['unknown column (mapping drift)', { code: '42703' }, 'query', 'internal'],
    ['anything else', { code: 'XX000' }, 'create', 'internal'],
  ];

  it.each(cases)('%s', async (_name, pg, op, code, details) => {
    const db = shopDb([{ id: uuid(1), name: 'A', owner_id: 'user-1' }]);
    const { adapter, errors } = shopAdapter(db);
    db.failNext({ message: SECRET_TEXT, ...pg });
    const call = {
      create: () => adapter.create(products, { name: 'B' }, ctxOf()),
      update: () => adapter.update(products, uuid(1), { name: 'C' }, ctxOf()),
      remove: () => adapter.remove(products, uuid(1), ctxOf()),
      query: () => adapter.query(products, { filters: [], sort: [], limit: 5 }, ctxOf()),
    }[op];
    const err = await call().then(
      () => null,
      (e: unknown) => e as { code: string; message: string; details?: object },
    );
    expect(err).not.toBeNull();
    expect(err!.code).toBe(code);
    if (details) expect(err!.details).toMatchObject(details);
    expect(JSON.stringify(err)).not.toContain('internal detail');
    expect(err!.message).not.toContain('Key (');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.info).toMatchObject({ op, collection: 'products', code: pg.code, returned: code });
    expect((errors[0]!.error as { message: string }).message).toBe(pg.message ?? SECRET_TEXT);
  });

  it('a network failure is internal ("could not be reached")', async () => {
    const db = shopDb([]);
    const { adapter, errors } = shopAdapter(db);
    db.throwNext(new TypeError(`fetch failed: ${SECRET_TEXT}`));
    await expect(adapter.query(products, { filters: [], sort: [], limit: 5 }, ctxOf())).rejects.toMatchObject({ code: 'internal', message: 'the database could not be reached' });
    expect(errors).toHaveLength(1);
  });

  it('a client factory that throws is internal; one that returns no client is a misconfiguration', async () => {
    const db = shopDb([]);
    const throwing = shopAdapter(db, { client: () => { throw new Error(SECRET_TEXT); } });
    await expect(throwing.adapter.get(products, uuid(1), ctxOf())).rejects.toMatchObject({ code: 'internal', message: 'could not open the database for this request' });
    const empty = shopAdapter(db, { client: () => ({}) as never });
    await expect(empty.adapter.get(products, uuid(1), ctxOf())).rejects.toMatchObject({ code: 'internal', message: 'the record adapter is misconfigured' });
  });

  it('an empty revision column is a misconfiguration; one that does not move on update is reported (the write stands)', async () => {
    const empty = shopDb([{ id: uuid(1), name: 'A', owner_id: 'user-1' }], { touch: undefined });
    const a = shopAdapter(empty);
    await expect(a.adapter.get(products, uuid(1), ctxOf())).rejects.toMatchObject({ code: 'internal', message: 'the record adapter is misconfigured' });
    expect(String((a.errors[0]!.error as Error).message)).toMatch(/no value in the revision column "updated_at"/);

    const frozen = shopDb([{ id: uuid(1), name: 'A', owner_id: 'user-1', updated_at: '2026-01-01T00:00:00Z' }], { touch: undefined });
    const b = shopAdapter(frozen);
    const e = (await b.adapter.get(products, uuid(1), ctxOf()))!;
    const res = await b.adapter.update(products, uuid(1), { name: 'B' }, { ...ctxOf(), baseRevision: e.revision });
    expect(res.revision).toBe(e.revision);
    expect(frozen.rows('products')[0]!.name).toBe('B');
    expect(b.errors).toHaveLength(1);
    expect(b.errors[0]!.info).toEqual({ op: 'update', collection: 'products' });
    expect(String((b.errors[0]!.error as Error).message)).toMatch(/did not change on update: add an update trigger/);
  });

  it('the default onError logs server-side without throwing', async () => {
    const db = shopDb([]);
    const { adapter } = shopAdapter(db, { onError: undefined });
    const original = console.error;
    const lines: unknown[][] = [];
    console.error = (...args: unknown[]) => void lines.push(args);
    try {
      db.failNext({ code: 'XX000', message: SECRET_TEXT });
      await expect(adapter.query(products, { filters: [], sort: [], limit: 1 }, ctxOf())).rejects.toMatchObject({ code: 'internal' });
    } finally {
      console.error = original;
    }
    expect(lines).toHaveLength(1);
    expect(String(lines[0]![0])).toContain('[mosto-cms] adapter-supabase query on "products" failed (internal)');
  });
});

describe('relation targets and permissions', () => {
  it('a relation target with only a relations entry is read-only: picker queries and labels work, writes are unsupported', async () => {
    const db = shopDb([]);
    const { adapter } = shopAdapter(db, {
      collections: {
        products: {
          table: 'products',
          scope: () => ({ store_id: 's1' }),
          columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
          relations: { supplier: { table: 'suppliers', label: 'name', scope: () => ({ store_id: 's1' }) } },
        },
      },
    } as never);
    const picker = await adapter.query(suppliers, { search: 'co', filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 10 }, ctxOf());
    expect(picker.entries.map((e) => [e.id, e.values.name])).toEqual([[uuid(902), 'Bolt & Co']]);
    const all = await adapter.query(suppliers, { filters: [], sort: [{ field: 'name', dir: 'asc' }], limit: 10 }, ctxOf());
    expect(all.entries.map((e) => e.values.name)).toEqual(['Acme', 'Bolt & Co']); // the other store's supplier is out of scope
    expect((await adapter.get(suppliers, uuid(901), ctxOf()))?.revision).toMatch(/^h[0-9a-z]+$/);
    await expect(adapter.update(suppliers, uuid(901), { name: 'x' }, ctxOf())).rejects.toMatchObject({ code: 'unsupported' });
    expect(await adapter.permissions!(suppliers, [uuid(901)], ctxOf())).toEqual({ [uuid(901)]: { update: false, remove: false } });
  });

  it('permissions: no method without rights hooks; with one, rows are judged by the host rule', async () => {
    const db = shopDb([
      { id: uuid(1), name: 'Mine', sku: 'u1', owner_id: 'user-1' },
      { id: uuid(2), name: 'Theirs', sku: 'u2', owner_id: 'user-2' },
    ]);
    expect(shopAdapter(db).adapter.permissions).toBeUndefined();
    const { adapter } = shopAdapter(db, {
      collections: {
        products: {
          table: 'products',
          scope: () => ({ store_id: 's1' }),
          columns: { live: 'is_live', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
          rights: (row: { values: Record<string, unknown> }, ctx: Ctx) => ({ update: row.values.sku === ctx.principal.id.replace('user-', 'u'), remove: false }),
        },
        suppliers: { table: 'suppliers' },
      },
    } as never);
    expect(await adapter.permissions!(products, [uuid(1), uuid(2), uuid(3)], ctxOf('user-1'))).toEqual({
      [uuid(1)]: { update: true, remove: false },
      [uuid(2)]: { update: false, remove: false },
    });
  });
});

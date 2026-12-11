/**
 * Record history (`history` option): the contract on the fake, the rows as
 * stored (columns, markers, scope), the cost in requests, the failure policy,
 * reading (scope, cursor, row-level security) and the mapping checks. Fake
 * shop data only.
 */
import { describe, expect, it } from 'vitest';
import { createCms, createMemoryAdapter, type Principal } from '@mosto-cms/core';
import { historyContractFixture, runRecordHistoryContract, TINY_JPEG_BASE64 } from '@mosto-cms/core/testing';

import { createSupabaseRecordAdapter, MappingError, type SupabaseHistoryOptions } from '../src/index.js';
import {
  CONTRACT_HISTORY_TABLE,
  contractGalleryMapping,
  contractMappings,
  fakeHistoryContractSetup,
  historyTable,
  mediaContractDatabase,
  type FakeAuth,
  type FakeTableDef,
} from '../src/testing/index.js';

runRecordHistoryContract(fakeHistoryContractSetup(), { describe, it, name: 'adapter-supabase history on the in-memory fake' });

const withGallery = () => {
  const c = contractMappings();
  c.items = { ...c.items!, gallery: contractGalleryMapping() };
  return c;
};
const authOf = (p: Principal): FakeAuth => ({ role: 'authenticated', sub: p.id, app_roles: [...p.roles] });

function setup(opts: { history?: Partial<SupabaseHistoryOptions> | false; global?: boolean; table?: FakeTableDef; collection?: Partial<SupabaseHistoryOptions> | false } = {}) {
  const fx = historyContractFixture();
  const db = mediaContractDatabase(fx, { [CONTRACT_HISTORY_TABLE]: opts.table ?? historyTable() });
  const collections = contractMappings();
  collections.items = { ...collections.items!, gallery: contractGalleryMapping(), ...(opts.collection !== undefined ? { history: opts.collection } : {}) };
  const errors: Array<{ op: string; returned?: string }> = [];
  const adapter = createSupabaseRecordAdapter({
    schema: fx.schema,
    collections,
    ...(opts.global === false ? {} : { history: { table: CONTRACT_HISTORY_TABLE, ...(opts.history || {}) } as SupabaseHistoryOptions }),
    client: (ctx) => db.client(authOf(ctx.principal)),
    onError: (_e, info) => void errors.push({ op: info.op, ...(info.returned ? { returned: info.returned } : {}) }),
  });
  const core = (p: Principal = fx.principals.editor, actor: 'human' | 'ai' = 'human') =>
    createCms({
      schema: fx.schema,
      adapter: createMemoryAdapter(),
      protocol: 'mosto-cms/2',
      records: adapter,
      access: { write: true, actor },
      principal: { ...p, access: { write: true, actor }, ...(actor === 'ai' ? { onBehalfOf: p.email } : {}) },
    });
  const since = () => {
    const at = db.requests.length;
    return () => db.requests.slice(at).map((r) => `${r.method} ${r.table}`);
  };
  const stored = () => db.rows(CONTRACT_HISTORY_TABLE);
  return { fx, db, adapter, core, since, stored, errors };
}

describe('rows as stored', () => {
  it('an update: who, the changed fields only, before and after as jsonb, the revision, the scope', async () => {
    const t = setup();
    const res = await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 99, title: 'Anvil' } });
    const [row] = t.stored();
    expect(row).toMatchObject({
      collection: 'items',
      record_id: 'item-01',
      op: 'update',
      actor: 'human',
      actor_id: 'editor-1',
      actor_label: 'editor@example.test',
      on_behalf_of: null,
      batch_id: null,
      changed_fields: ['price'],
      before: { price: 120.5 },
      after: { price: 99 },
      revision: res.revision,
      scope: { shop_id: 'shop-1' },
    });
    expect(typeof row?.id).toBe('string');
    expect(typeof row?.created_at).toBe('string');
  });

  it('an AI write names the person it acts for', async () => {
    const t = setup();
    const r = await t.core().getEntry({ collection: 'items', id: 'item-02' });
    await t.core(t.fx.principals.editor, 'ai').updateEntry({ collection: 'items', id: 'item-02', values: { stock: 1, notes: 'Two players' }, baseRevision: r.revision });
    expect(t.stored()[0]).toMatchObject({ actor: 'ai', on_behalf_of: 'editor@example.test', changed_fields: ['stock', 'notes'] });
  });

  it('redact and long strings: markers in the stored JSON, never the hidden value', async () => {
    const t = setup({ history: { redact: ['notes'], maxStringLength: 20 } });
    await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { notes: 'secret supplier price', title: 'A'.repeat(30) } });
    const [row] = t.stored();
    expect(row?.before).toEqual({ notes: { $redacted: true }, title: 'Anvil' });
    expect(row?.after).toEqual({ notes: { $redacted: true }, title: { $truncated: true, value: 'A'.repeat(20), length: 30 } });
    expect(JSON.stringify(row)).not.toContain('secret');
  });

  it('a create stores the values as the database saved them; a delete the row before', async () => {
    const t = setup();
    const created = await t.core().createEntry({ collection: 'items', values: { title: 'Kettle', category: 'tools', price: 20 } });
    expect(t.stored()[0]).toMatchObject({ op: 'create', record_id: created.id, before: null, after: { title: 'Kettle', category: 'tools', price: 20 }, revision: created.revision });
    await t.core().deleteEntry({ collection: 'items', id: created.id });
    const del = t.stored()[1];
    expect(del).toMatchObject({ op: 'delete', after: null, revision: null });
    expect((del?.before as Record<string, unknown>).title).toBe('Kettle');
  });

  it('photo actions: a summary keyed by the gallery, no path or bytes', async () => {
    const t = setup();
    const up = await t.core().uploadRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64, alt: 'Front' });
    await t.core().updateRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', mediaId: up.item.id, alt: 'Side' });
    const rows = t.stored();
    expect(rows.map((r) => r.op)).toEqual(['media_upload', 'media_alt']);
    expect(rows[0]).toMatchObject({ changed_fields: ['photos'], before: null, after: { photos: { ids: [up.item.id], alt: 'Front' } } });
    expect(rows[1]).toMatchObject({ before: { photos: { ids: [up.item.id], alt: 'Front' } }, after: { photos: { ids: [up.item.id], alt: 'Side' } } });
    expect(JSON.stringify(rows)).not.toMatch(/item-03\/|\.jpg/);
  });
});

describe('cost in requests', () => {
  it('without history: no extra request', async () => {
    const t = setup({ global: false });
    const done = t.since();
    await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 5 } });
    expect(done().filter((r) => !r.startsWith('GET '))).toEqual(['PATCH items']);
    expect(t.adapter.history).toBeUndefined();
    expect(t.core().describe().collections.find((c) => c.key === 'items')?.capabilities?.history).toBe(false);
  });

  it('one update: one read before, the update, one insert', async () => {
    const t = setup();
    const done = t.since();
    await t.adapter.update(t.fx.collection, 'item-01', { price: 5 }, { principal: t.fx.principals.editor });
    expect(done()).toEqual(['GET items', 'PATCH items', `POST ${CONTRACT_HISTORY_TABLE}`]);
  });

  it('a bulk call: ONE read for every "before" row, then one update and one insert per row', async () => {
    const t = setup();
    const done = t.since();
    const res = await t.core().updateEntries({ collection: 'items', items: [{ id: 'item-01' }, { id: 'item-02' }, { id: 'item-03' }], values: { published: false } });
    expect(res.succeeded).toBe(3);
    const writes = done();
    expect(writes.filter((r) => r === 'GET items')).toHaveLength(1);
    expect(writes.filter((r) => r === 'PATCH items')).toHaveLength(3);
    expect(writes.filter((r) => r === `POST ${CONTRACT_HISTORY_TABLE}`)).toHaveLength(3);
    expect(new Set(t.stored().map((r) => r.batch_id))).toEqual(new Set([res.batchId]));
  });
});

describe('failure policy', () => {
  it('a refused history insert: the write stands, the result warns, onError is told (a warning)', async () => {
    // Inserts refused for everyone: no insert policy.
    const table = historyTable();
    table.rls = { select: table.rls?.select as NonNullable<NonNullable<FakeTableDef['rls']>['select']> };
    const t = setup({ table });
    const res = await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 7 } });
    expect(res.warnings).toEqual(['history_failed']);
    expect(res.entry?.values.price).toBe(7);
    expect(t.stored()).toEqual([]);
    expect(t.errors).toContainEqual({ op: 'historyWrite' });
    const photo = await t.core().uploadRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64 });
    expect(photo.warnings).toEqual(['history_failed']);
  });

  it('a network failure on the insert: same, never an error to the caller', async () => {
    const t = setup();
    const adapter = createSupabaseRecordAdapter({
      schema: t.fx.schema,
      collections: withGallery(),
      history: { table: CONTRACT_HISTORY_TABLE },
      client: (ctx) => {
        const c = t.db.client(authOf(ctx.principal));
        return { ...c, from: (name: string) => (name === CONTRACT_HISTORY_TABLE ? { insert: () => Promise.reject(new Error('socket hang up')) } : c.from(name)) } as unknown as typeof c;
      },
      onError: () => {},
    });
    const cms = createCms({ schema: t.fx.schema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2', records: adapter, principal: t.fx.principals.editor });
    const res = await cms.deleteEntry({ collection: 'items', id: 'item-05' });
    expect(res).toEqual({ id: 'item-05', deleted: true, warnings: ['history_failed'] });
  });
});

describe('reading', () => {
  it('only rows of the caller\'s scope; rows the policy hides are not shown', async () => {
    const t = setup();
    await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 1 } });
    // A row of another shop for the same record id, written straight into the table.
    t.db.client({ role: 'service_role' }).from(CONTRACT_HISTORY_TABLE).insert({ collection: 'items', record_id: 'item-01', op: 'update', actor: 'human', actor_id: 'x', before: {}, after: {}, scope: { shop_id: 'shop-2' } });
    await Promise.resolve();
    const page = await t.core().entryHistory({ collection: 'items', id: 'item-01' });
    expect(page.entries).toHaveLength(1);
    const hidden = setup({ table: { ...historyTable(), rls: { insert: historyTable().rls?.insert as never, select: () => false } } });
    await hidden.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 1 } });
    expect((await hidden.core().entryHistory({ collection: 'items', id: 'item-01' })).entries).toEqual([]);
  });

  it('a bad cursor is bad_request; a collection with history false is unsupported', async () => {
    const t = setup();
    await expect(t.core().entryHistory({ collection: 'items', id: 'item-01', cursor: 'nope' })).rejects.toMatchObject({ code: 'bad_request' });
    const off = setup({ collection: false });
    expect(off.core().describe().collections.find((c) => c.key === 'items')?.capabilities?.history).toBe(false);
    await off.core().updateEntry({ collection: 'items', id: 'item-01', values: { price: 1 } });
    expect(off.stored()).toEqual([]);
  });

  it('a field redacted later is hidden in old rows too', async () => {
    const t = setup();
    await t.core().updateEntry({ collection: 'items', id: 'item-01', values: { notes: 'old secret' } });
    const later = createSupabaseRecordAdapter({
      schema: t.fx.schema,
      collections: withGallery(),
      history: { table: CONTRACT_HISTORY_TABLE, redact: ['notes'] },
      client: (ctx) => t.db.client(authOf(ctx.principal)),
      onError: () => {},
    });
    const cms = createCms({ schema: t.fx.schema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2', records: later, principal: t.fx.principals.editor });
    const [e] = (await cms.entryHistory({ collection: 'items', id: 'item-01' })).entries;
    expect(e?.changes).toEqual([{ path: 'notes', before: null, after: null, redacted: true }]);
  });
});

describe('mapping checks', () => {
  const make = (history: unknown, local?: unknown) => () => {
    const fx = historyContractFixture();
    const collections = contractMappings();
    collections.items = { ...collections.items!, gallery: contractGalleryMapping(), ...(local !== undefined ? { history: local as never } : {}) };
    createSupabaseRecordAdapter({ schema: fx.schema, collections, history: history as SupabaseHistoryOptions, client: () => ({}) as never });
  };
  it('refuses bad options with a clear message', () => {
    expect(make({ table: 'bad name' })).toThrow(MappingError);
    expect(make({ table: 'h', columns: { nope: 'x' } })).toThrow(/not a history column/);
    expect(make({ table: 'h', columns: { recordId: null } })).toThrow(/cannot be null/);
    expect(make({ table: 'h', columns: { op: 'actor' } })).toThrow(/same column/);
    expect(make({ table: 'h' }, { redact: ['nope'] })).toThrow(/not a field/);
    expect(make({ table: 'h', redact: ['stock'] })).not.toThrow(); // adapter-wide: where the field exists
    expect(make({ table: 'h', limit: 500 })).toThrow(/limit/);
    expect(make({ table: 'h', extra: 1 })).toThrow(/not a history option/);
    expect(make({ table: 'h', columns: { scope: null }, scope: () => ({ a: 1 }) })).toThrow(/nowhere to store/);
    expect(make(undefined, { table: 'h2', columns: { batchId: null, changedFields: null } })).not.toThrow();
    expect(make({ table: 'h' }, false)).not.toThrow();
  });
});

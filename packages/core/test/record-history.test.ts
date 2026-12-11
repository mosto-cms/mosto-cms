import { describe, expect, it } from 'vitest';

import {
  auditOf,
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  handleRequest,
  historyChanges,
  historyDiff,
  mediaHistoryDiff,
  readMediaHistory,
  storedHistoryValue,
  type Ctx,
  type RecordAdapter,
} from '../src/index.js';
import { contractCanWrite, recordHistoryContract, runRecordHistoryContract, type HistoryContractFixture } from '../src/testing/record-contract.js';
import { editor, pagesFile, productRows, recordsSchema } from './fixtures/records.js';
import { expectCode } from './helpers.js';

function memorySubject(fx: HistoryContractFixture) {
  const adapter = createMemoryRecordAdapter({
    rows: { items: fx.rows, people: fx.people },
    canWrite: (_c, row, ctx) => contractCanWrite(row, ctx),
    media: { photos: { items: Object.fromEntries(Object.entries(fx.photos).map(([id, list]) => [id, { photos: list }])) } },
    history: fx.history,
  });
  return { adapter, failNextHistory: () => adapter.failNextHistory() };
}

runRecordHistoryContract(memorySubject, { describe, it, name: 'record history contract: memory' });

describe('the history contract catches broken adapters', () => {
  it('fails an adapter that stores history for a refused write', async () => {
    const leaky = (fx: HistoryContractFixture) => {
      const inner = memorySubject(fx).adapter;
      const adapter: RecordAdapter = {
        ...inner,
        update: async (c, id, values, ctx) => {
          try {
            return await inner.update(c, id, values, ctx);
          } catch (err) {
            // Records the attempt anyway: a history row for something that never happened.
            await inner.update(c, id, {}, { ...ctx, principal: { ...ctx.principal, roles: ['editor'] } }).catch(() => undefined);
            throw err;
          }
        },
      };
      return { adapter };
    };
    const c = recordHistoryContract(leaky).find((x) => x.name.startsWith('a refused write stores nothing'));
    await expect(c?.run()).rejects.toThrow(/no entry for any refused write|adds at most one entry/);
  });

  it('fails an adapter that drops the AI person', async () => {
    const forgetful = (fx: HistoryContractFixture) => {
      const inner = memorySubject(fx).adapter;
      const adapter: RecordAdapter = {
        ...inner,
        update: (c, id, values, ctx) => inner.update(c, id, values, { ...ctx, audit: { ...(ctx.audit as NonNullable<Ctx['audit']>), actor: 'human', onBehalfOf: undefined as never } }),
      };
      return { adapter };
    };
    const c = recordHistoryContract(forgetful).find((x) => x.name.startsWith('an AI write'));
    await expect(c?.run()).rejects.toThrow(/AI entry/);
  });
});

describe('history values', () => {
  it('keeps short values, cuts long strings and lists, and marks them', () => {
    expect(storedHistoryValue('short')).toBe('short');
    expect(storedHistoryValue(12)).toBe(12);
    expect(storedHistoryValue(undefined)).toBeNull();
    expect(storedHistoryValue('é'.repeat(5), { maxStringLength: 3 })).toEqual({ $truncated: true, value: 'ééé', length: 5 });
    expect(storedHistoryValue(['ab', 'abcdef'], { maxStringLength: 4 })).toEqual({ $truncated: true, value: ['ab', 'abcd'], length: 2 });
    const long = Array.from({ length: 250 }, (_, i) => `t${i}`);
    expect((storedHistoryValue(long) as { value: string[] }).value).toHaveLength(200);
    // Default cap: 2,000 characters.
    expect((storedHistoryValue('x'.repeat(2001)) as { value: string }).value).toHaveLength(2000);
    expect(storedHistoryValue('x'.repeat(2000))).toHaveLength(2000);
  });

  it('diffs: create keeps the given fields; update only what changed; delete the snapshot; redact hides values', () => {
    expect(historyDiff('create', null, { a: 1, b: 'x' })).toEqual({ changedFields: ['a', 'b'], before: null, after: { a: 1, b: 'x' } });
    expect(historyDiff('update', { a: 1, b: 'x', c: ['p'] }, { a: 1, b: 'y', c: ['p'] })).toEqual({ changedFields: ['b'], before: { b: 'x' }, after: { b: 'y' } });
    expect(historyDiff('update', { a: null }, { a: 'set' })).toEqual({ changedFields: ['a'], before: { a: null }, after: { a: 'set' } });
    expect(historyDiff('delete', { a: 1 }, null)).toEqual({ changedFields: ['a'], before: { a: 1 }, after: null });
    expect(historyDiff('update', { secret: 'old' }, { secret: 'new' }, { redact: ['secret'] })).toEqual({
      changedFields: ['secret'],
      before: { secret: { $redacted: true } },
      after: { secret: { $redacted: true } },
    });
  });

  it('reads stored rows back, markers included; unknown shapes become null', () => {
    expect(historyChanges(['a', 'b', 'c'], { a: 1, b: { $truncated: true, value: 'abc', length: 9 }, c: { $redacted: true } }, { a: 2, b: 'z', c: { $redacted: true } })).toEqual([
      { path: 'a', before: 1, after: 2 },
      { path: 'b', before: 'abc', after: 'z', truncated: true },
      { path: 'c', before: null, after: null, redacted: true },
    ]);
    expect(historyChanges(null, { x: { weird: 1 } }, null)).toEqual([{ path: 'x', before: null, after: null }]);
  });

  it('photo actions: a summary keyed by the gallery, read back per action', () => {
    const up = mediaHistoryDiff('media_upload', 'photos', { ids: ['m1'], altAfter: 'Front' });
    expect(up).toEqual({ changedFields: ['photos'], before: null, after: { photos: { ids: ['m1'], alt: 'Front' } } });
    expect(readMediaHistory('media_upload', up.changedFields, up.before, up.after)).toEqual({ field: 'photos', ids: ['m1'], alt: { before: null, after: 'Front' } });
    const re = mediaHistoryDiff('media_reorder', 'photos', { ids: ['b', 'a'], orderBefore: ['a', 'b'], orderAfter: ['b', 'a'] });
    expect(readMediaHistory('media_reorder', re.changedFields, re.before, re.after)).toEqual({ field: 'photos', ids: ['b', 'a'], order: { before: ['a', 'b'], after: ['b', 'a'] } });
    const rm = mediaHistoryDiff('media_remove', 'photos', { ids: ['m1'], altBefore: 'Front' });
    expect(readMediaHistory('media_remove', rm.changedFields, rm.before, rm.after)).toEqual({ field: 'photos', ids: ['m1'], alt: { before: 'Front', after: null } });
    expect(readMediaHistory('update', ['photos'], null, null)).toBeNull();
  });

  it('auditOf: the core audit, else derived from the principal', () => {
    const ctx: Ctx = { principal: { ...editor, access: { write: true, actor: 'ai' }, onBehalfOf: 'someone@example.test' } };
    expect(auditOf(ctx)).toEqual({ actor: 'ai', actorId: editor.id, actorLabel: editor.email, via: editor.via, onBehalfOf: 'someone@example.test' });
    const audit = { actor: 'human' as const, actorId: 'a', actorLabel: 'A', via: 'key' as const };
    expect(auditOf({ ...ctx, audit })).toBe(audit);
  });
});

describe('entryHistory in the core', () => {
  const setup = (records: RecordAdapter) =>
    createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: editor });

  it('unsupported without an adapter history; the capability says so', async () => {
    const records = createMemoryRecordAdapter({ rows: { products: productRows }, history: false });
    const cms = setup(records);
    expect(records.history).toBeUndefined();
    expect(cms.describe().collections.find((c) => c.key === 'products')?.capabilities?.history).toBe(false);
    await expectCode(cms.entryHistory({ collection: 'products', id: 'p1' }), 'unsupported');
  });

  it('validates limit, cursor and id; caps limit at 100; default 50', async () => {
    const records = createMemoryRecordAdapter({ rows: { products: productRows } });
    let seen: unknown = null;
    const inner = records.history!;
    records.history = async (c, id, ctx) => ((seen = { limit: ctx.limit, cursor: ctx.cursor }), inner(c, id, ctx));
    const cms = setup(records);
    await cms.entryHistory({ collection: 'products', id: 'p1' });
    expect(seen).toEqual({ limit: 50, cursor: undefined });
    await cms.entryHistory({ collection: 'products', id: 'p1', limit: 500 });
    expect(seen).toEqual({ limit: 100, cursor: undefined });
    await expectCode(cms.entryHistory({ collection: 'products', id: 'p1', limit: 1.5 }), 'bad_request');
    await expectCode(cms.entryHistory({ collection: 'products', id: 'p1', cursor: '' }), 'bad_request');
    await expectCode(cms.entryHistory({ collection: 'products', id: '' }), 'bad_request');
    await expectCode(cms.entryHistory({ collection: 'products', id: 'nope' }), 'not_found');
  });

  it('cleans the adapter answer: unknown ops, undeclared fields and photo actions on undeclared galleries are dropped', async () => {
    const records = createMemoryRecordAdapter({ rows: { products: productRows } });
    records.history = async () => ({
      entries: [
        { date: '2026-01-02T00:00:00.000Z', op: 'update', actor: { id: 'x', ai: true, onBehalfOf: 'p@example.test', label: 'X' }, changes: [{ path: 'price', before: 1, after: { $truncated: true, value: 'abc', length: 9 } as never }, { path: 'secretColumn', before: 'a', after: 'b' }], batchId: 'b1', batchSize: 3 },
        { date: '2026-01-01T00:00:00.000Z', op: 'hack' as never, actor: {} },
        { date: '2026-01-01T00:00:00.000Z', op: 'media_upload', actor: {}, media: { field: 'nope', ids: ['m'] } },
      ],
      next: 'c2',
    });
    const page = await setup(records).entryHistory({ collection: 'products', id: 'p1' });
    expect(page).toEqual({
      entries: [
        {
          date: '2026-01-02T00:00:00.000Z',
          op: 'update',
          actor: { id: 'x', label: 'X', onBehalfOf: 'p@example.test', ai: true },
          batchId: 'b1',
          batchSize: 3,
          changes: [{ path: 'price', before: 1, after: 'abc', truncated: true }],
        },
      ],
      next: 'c2',
    });
  });

  it('the protocol passes limit and cursor (v2), and v1 does not know entryHistory', async () => {
    const records = createMemoryRecordAdapter({ rows: { products: productRows } });
    const cms = setup(records);
    for (const price of [1, 2, 3]) await cms.updateEntry({ collection: 'products', id: 'p1', values: { price } });
    const first = await handleRequest(cms, { op: 'entryHistory', input: { collection: 'products', id: 'p1', limit: 2 } });
    expect(first.status).toBe(200);
    const r1 = (first.body as { result: { entries: unknown[]; next?: string } }).result;
    expect(r1.entries).toHaveLength(2);
    const second = await handleRequest(cms, { op: 'entryHistory', input: { collection: 'products', id: 'p1', limit: 2, cursor: r1.next } });
    expect((second.body as { result: { entries: unknown[] } }).result.entries).toHaveLength(1);
    const bad = await handleRequest(cms, { op: 'entryHistory', input: { collection: 'products', id: 'p1', cursor: 5 } });
    expect(bad.status).toBe(400);
    const v1 = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), records, principal: editor });
    const old = await handleRequest(v1, { op: 'entryHistory', input: { collection: 'products', id: 'p1' } });
    expect(old.status).toBe(400);
  });

  it('every write carries the audit; a bulk call shares one batch id and lists its ids', async () => {
    const records = createMemoryRecordAdapter({ rows: { products: productRows } });
    const audits: unknown[] = [];
    const inner = records.update;
    records.update = (c, id, values, ctx) => (audits.push(ctx.audit), inner(c, id, values, ctx));
    const cms = createCms({ schema: recordsSchema, adapter: createMemoryAdapter(pagesFile), protocol: 'mosto-cms/2', records, principal: { ...editor, onBehalfOf: 'boss@example.test' }, access: { write: true, actor: 'ai' } });
    const p1 = await cms.getEntry({ collection: 'products', id: 'p1' });
    const p2 = await cms.getEntry({ collection: 'products', id: 'p2' });
    await cms.updateEntry({ collection: 'products', id: 'p1', values: { price: 9 }, baseRevision: p1.revision });
    expect(audits[0]).toEqual({ actor: 'ai', actorId: editor.id, actorLabel: editor.email, via: editor.via, onBehalfOf: 'boss@example.test' });
    const p1b = await cms.getEntry({ collection: 'products', id: 'p1' });
    const res = await cms.updateEntries({ collection: 'products', items: [{ id: 'p1', baseRevision: p1b.revision }, { id: 'p2', baseRevision: p2.revision }], values: { online: false } });
    const [a, b] = audits.slice(1) as Array<{ batchId: string; batchIds: string[] }>;
    expect(a?.batchId).toBe(res.batchId);
    expect(b?.batchId).toBe(res.batchId);
    expect(a?.batchIds).toEqual(['p1', 'p2']);
  });
});

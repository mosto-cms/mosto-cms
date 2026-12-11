/**
 * The record history contract: one test suite for every `RecordAdapter` that
 * keeps a history (`adapter.history`). Same shape as the record and media
 * contracts:
 *
 *   import { describe, it } from 'vitest';
 *   import { runRecordHistoryContract } from '@mosto-cms/core/testing';
 *   runRecordHistoryContract(async (fixture) => ({ adapter: await myAdapter(fixture) }), { describe, it });
 *
 * `setup` gets the media contract fixture (the `items` records, their
 * `photos` gallery and the same access rule) plus `fixture.history`: build
 * the adapter with that history configuration (`redact: ['stock']`,
 * `maxStringLength: 200`). Photo cases run only when the adapter has `media`.
 * `failNextHistory()` (optional) makes storing the next history row fail, to
 * check the failure policy: the write stands, the result warns `history_failed`.
 *
 * Every write goes through the core (`createCms`), as in an app: the core
 * passes who writes (`ctx.audit`) and the batch id of bulk calls.
 *
 * Fixture data is fake. Nothing here talks to a network.
 */
import { CmsError, type CmsErrorCode } from '../errors.js';
import { createCms } from '../cms.js';
import { createMemoryAdapter } from '../memory.js';
import type { Ctx, Principal, RecordAdapter, RecordEntry, RecordHistoryEntry, RecordHistoryPage } from '../records.js';
import type { RecordCollectionDef } from '../schema.js';
import { mediaContractFixture, TINY_JPEG_BASE64, type MediaContractFixture } from './media-contract.js';

export type HistoryContractFixture = MediaContractFixture & {
  /** Build the adapter's history with exactly this: `stock` never stored, strings cut at 200 characters. */
  history: { redact: string[]; maxStringLength: number };
};

export type HistoryContractSubject = {
  /** The record adapter, with `history` (and `media` for the photo cases). */
  adapter: RecordAdapter;
  /** Make storing the next history row fail (optional: the warning case is skipped without it). */
  failNextHistory?(): void;
  ctxFor?(principal: Principal): Ctx;
  requestFor?(principal: Principal): Request;
  teardown?(): void | Promise<void>;
};

export type HistoryContractSetup = (fixture: HistoryContractFixture) => HistoryContractSubject | Promise<HistoryContractSubject>;

export type HistoryContractCase = { name: string; run: () => Promise<void> };

/** A fresh copy of the history contract fixture. */
export function historyContractFixture(): HistoryContractFixture {
  return { ...mediaContractFixture(), history: { redact: ['stock'], maxStringLength: 200 } };
}

const fail = (msg: string): never => {
  throw new Error(`record history contract: ${msg}`);
};

function eq(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function ok(cond: unknown, what: string): void {
  if (!cond) fail(what);
}

async function rejects(p: Promise<unknown>, code: CmsErrorCode, what: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CmsError && err.code === code) return;
    fail(`${what}: expected "${code}", got ${err instanceof CmsError ? err.code : String(err)}`);
  }
  fail(`${what}: expected "${code}", but it resolved`);
}

const pageOf = (raw: RecordHistoryEntry[] | RecordHistoryPage): RecordHistoryPage => (Array.isArray(raw) ? { entries: raw } : raw);
const changesOf = (e: RecordHistoryEntry | undefined) => (e?.changes ?? []).map((c) => [c.path, c.before, c.after]);

type H = {
  fx: HistoryContractFixture;
  a: RecordAdapter;
  c: RecordCollectionDef;
  ed: Ctx;
  subject: HistoryContractSubject;
  /** A core for `principal` (default: the editor), as an app would call it. */
  core(principal?: Principal, actor?: 'human' | 'ai'): ReturnType<typeof createCms>;
  /** The adapter's own history (newest first), read as the editor: works for deleted entries too. */
  raw(id: string, limit?: number): Promise<RecordHistoryEntry[]>;
  row(id: string): Promise<RecordEntry | null>;
};

/** The cases, for any runner (each `run` throws on failure). */
export function recordHistoryContract(setup: HistoryContractSetup): HistoryContractCase[] {
  const cases: Array<[string, (t: H) => Promise<void>]> = [];
  const test = (name: string, fn: (t: H) => Promise<void>) => cases.push([name, fn]);

  test('create, update and delete each store one entry: who, when, what, the revision after', async (t) => {
    const cms = t.core();
    const created = await cms.createEntry({ collection: 'items', values: { title: 'Kettle', category: 'tools', price: 20, notes: 'Steel' } });
    ok(!created.warnings, 'no warning on a normal write');
    let [e] = (await cms.entryHistory({ collection: 'items', id: created.id })).entries;
    eq(e?.op, 'create', 'create op');
    eq(e?.revision, created.revision, 'revision after the create');
    eq([e?.actor.id, e?.actor.ai ?? false], ['editor-1', false], 'actor of the create');
    ok(e?.actor.label === 'editor@example.test' || e?.actor.email === 'editor@example.test', 'actor label (the e-mail at the time)');
    ok(!e?.batchId, 'a single write has no batch id');
    ok(!Number.isNaN(Date.parse(e?.date ?? '')), 'an ISO date');
    const createdChanges = new Map(changesOf(e).map(([p, b, a]) => [p, [b, a]]));
    eq(createdChanges.get('title'), [null, 'Kettle'], 'create: title after');
    eq(createdChanges.get('price'), [null, 20], 'create: price after');

    const updated = await cms.updateEntry({ collection: 'items', id: created.id, values: { title: 'Kettle', price: 25, notes: null }, baseRevision: created.revision });
    const page = await cms.entryHistory({ collection: 'items', id: created.id });
    eq(page.entries.map((x) => x.op), ['update', 'create'], 'newest first');
    e = page.entries[0];
    eq(e?.revision, updated.revision, 'revision after the update');
    eq(changesOf(e).sort(), [['notes', 'Steel', null], ['price', 20, 25]], 'update: only the fields that changed, before and after (null clears)');

    await cms.deleteEntry({ collection: 'items', id: created.id });
    await rejects(cms.entryHistory({ collection: 'items', id: created.id }), 'not_found', 'history of an entry that is gone, through the core');
    const [d] = await t.raw(created.id);
    eq(d?.op, 'delete', 'delete op (kept by the store after the entry is gone)');
    const gone = new Map(changesOf(d).map(([p, b, a]) => [p, [b, a]]));
    eq(gone.get('title'), ['Kettle', null], 'delete: the snapshot before');
    eq(gone.get('price'), [25, null], 'delete: price before');
  });

  test('a refused write stores nothing (forbidden, conflict, invalid values, AI delete)', async (t) => {
    const before = (await t.raw('item-02')).length;
    const r2 = (await t.row('item-02')) as RecordEntry;
    await rejects(t.core(t.fx.principals.contributor).updateEntry({ collection: 'items', id: 'item-02', values: { price: 1 } }), 'forbidden', 'contributor on a row not theirs');
    await t.a.update(t.c, 'item-02', { stock: 13 }, t.ed); // moves the revision (direct adapter call: one entry)
    const after = (await t.raw('item-02')).length;
    ok(after <= before + 1, 'a direct adapter write adds at most one entry');
    await rejects(t.core().updateEntry({ collection: 'items', id: 'item-02', values: { price: 2 }, baseRevision: r2.revision }), 'conflict', 'stale revision');
    await rejects(t.core().updateEntry({ collection: 'items', id: 'item-02', values: { price: -5 } }), 'validation_failed', 'invalid value');
    await rejects(t.core(t.fx.principals.editor, 'ai').deleteEntry({ collection: 'items', id: 'item-02' }), 'forbidden', 'AI delete');
    eq((await t.raw('item-02')).length, after, 'no entry for any refused write');
    await rejects(t.core(t.fx.principals.contributor).createEntry({ collection: 'items', values: { title: 'Nope', category: 'tools', owner: 'contributor-2' } }), 'forbidden', 'refused create');
  });

  test('an AI write records actor ai and the person it acts for', async (t) => {
    const r = (await t.row('item-03')) as RecordEntry;
    const ai = t.core(t.fx.principals.editor, 'ai');
    await ai.updateEntry({ collection: 'items', id: 'item-03', values: { price: 23.5 }, baseRevision: r.revision });
    const [e] = (await ai.entryHistory({ collection: 'items', id: 'item-03' })).entries;
    eq([e?.op, e?.actor.ai, e?.actor.onBehalfOf], ['update', true, 'editor@example.test'], 'AI entry');
    eq(changesOf(e), [['price', 22.9, 23.5]], 'AI change before and after');
  });

  test('a bulk change stores one entry per written row, all with the same batch id', async (t) => {
    const res = await t.core(t.fx.principals.contributor).updateEntries({
      collection: 'items',
      items: [{ id: 'item-01' }, { id: 'item-02' }, { id: 'item-03' }],
      values: { published: true },
    });
    eq(res.results.map((r) => (r.ok ? 'ok' : r.code)), ['ok', 'forbidden', 'ok'], 'results');
    ok(typeof res.batchId === 'string' && res.batchId, 'the result names the batch');
    const e1 = (await t.raw('item-01'))[0];
    const e3 = (await t.raw('item-03'))[0];
    eq([e1?.batchId, e3?.batchId], [res.batchId, res.batchId], 'same batch id on every written row');
    eq(changesOf(e3), [['published', false, true]], 'bulk: before and after');
    eq(changesOf(e1), [], 'a row already at the value: an entry with no field changed');
    ok((await t.raw('item-02')).every((e) => e.batchId !== res.batchId), 'no entry for the refused row');
    if (e1?.batchSize !== undefined) eq(e1.batchSize, 2, 'batch size: the rows written');

    const del = await t.core().deleteEntries({ collection: 'items', items: [{ id: 'item-07' }, { id: 'item-08' }] });
    const [d7] = await t.raw('item-07');
    const [d8] = await t.raw('item-08');
    eq([d7?.op, d8?.op], ['delete', 'delete'], 'bulk delete entries');
    eq([d7?.batchId, d8?.batchId], [del.batchId, del.batchId], 'bulk delete shares a batch id');
    ok(del.batchId !== res.batchId, 'each call has its own batch id');
  });

  test('redacted fields are named but never stored; long strings are cut and marked', async (t) => {
    const cms = t.core();
    await cms.updateEntry({ collection: 'items', id: 'item-04', values: { stock: 8, notes: 'n'.repeat(300) } });
    const [e] = (await cms.entryHistory({ collection: 'items', id: 'item-04' })).entries;
    const stock = e?.changes?.find((c) => c.path === 'stock');
    eq([stock?.redacted, stock?.before, stock?.after], [true, null, null], 'stock: changed, values not stored');
    const notes = e?.changes?.find((c) => c.path === 'notes');
    eq([notes?.truncated, notes?.before, typeof notes?.after === 'string' ? [...notes.after].length : null], [true, 'Cordless', 200], 'notes: cut at 200 characters and marked');
  });

  test('pages: newest first, limit and cursor visit every entry once', async (t) => {
    const cms = t.core();
    for (const stock of [1, 2, 3, 4, 5]) await cms.updateEntry({ collection: 'items', id: 'item-05', values: { price: stock } });
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await cms.entryHistory({ collection: 'items', id: 'item-05', limit: 2, ...(cursor ? { cursor } : {}) });
      ok(page.entries.length <= 2, 'at most limit entries');
      for (const e of page.entries) seen.push(e.changes?.find((c) => c.path === 'price')?.after as number);
      if (!page.next) break;
      cursor = page.next;
    }
    eq(seen.slice(0, 5), [5, 4, 3, 2, 1], 'every update once, newest first');
  });

  test('photo actions store a summary (ids, description, order), never the file', async (t) => {
    if (!t.a.media) return;
    const cms = t.core();
    const up = await cms.uploadRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64, alt: 'Cover, front' });
    let [e] = (await cms.entryHistory({ collection: 'items', id: 'item-03' })).entries;
    eq([e?.op, e?.media?.field, e?.media?.ids, e?.media?.alt?.after], ['media_upload', 'photos', [up.item.id], 'Cover, front'], 'upload');
    ok(!JSON.stringify(e).includes(TINY_JPEG_BASE64.slice(0, 40)), 'no file bytes in the history');
    await cms.updateRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', mediaId: up.item.id, alt: 'Cover, side' });
    [e] = (await cms.entryHistory({ collection: 'items', id: 'item-03' })).entries;
    eq([e?.op, e?.media?.alt], ['media_alt', { before: 'Cover, front', after: 'Cover, side' }], 'description');
    const list = (await cms.getEntry({ collection: 'items', id: 'item-01' })).values.photos as Array<{ id: string }>;
    const order = list.map((p) => p.id).reverse();
    await cms.reorderRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', order });
    [e] = (await cms.entryHistory({ collection: 'items', id: 'item-01' })).entries;
    eq([e?.op, e?.media?.order], ['media_reorder', { before: [...order].reverse(), after: order }], 'reorder');
    await cms.removeRecordMedia({ collection: 'items', id: 'item-03', field: 'photos', mediaId: up.item.id });
    [e] = (await cms.entryHistory({ collection: 'items', id: 'item-03' })).entries;
    eq([e?.op, e?.media?.ids, e?.media?.alt?.before], ['media_remove', [up.item.id], 'Cover, side'], 'remove');
    const n = (await t.raw('item-02')).length;
    await rejects(t.core(t.fx.principals.contributor).updateRecordMedia({ collection: 'items', id: 'item-02', field: 'photos', mediaId: 'photo-b1', alt: 'x' }), 'forbidden', 'refused photo action');
    eq((await t.raw('item-02')).length, n, 'no entry for a refused photo action');
  });

  test('if storing the history fails, the write stands and the result warns history_failed', async (t) => {
    if (!t.subject.failNextHistory) return;
    const n = (await t.raw('item-06')).length;
    t.subject.failNextHistory();
    const res = await t.core().updateEntry({ collection: 'items', id: 'item-06', values: { price: 11 } });
    eq(res.warnings, ['history_failed'], 'warning');
    eq((await t.row('item-06'))?.values.price, 11, 'the write was not undone');
    eq((await t.raw('item-06')).length, n, 'no entry');
    t.subject.failNextHistory();
    const bulk = await t.core().updateEntries({ collection: 'items', items: [{ id: 'item-06' }, { id: 'item-01' }], values: { published: false } });
    eq([bulk.succeeded, bulk.warnings], [2, ['history_failed']], 'bulk: written, with the warning');
    eq(bulk.results.map((r) => (r.ok ? (r.warnings ?? []) : r.code)), [['history_failed'], []], 'the warning is on the item whose history failed');
  });

  test('entryHistory: read role and a readable entry; an unknown id is not_found', async (t) => {
    const cms = t.core(t.fx.principals.contributor);
    const page = await cms.entryHistory({ collection: 'items', id: 'item-02' });
    ok(Array.isArray(page.entries), 'a reader sees the history of a row they cannot change');
    await rejects(cms.entryHistory({ collection: 'items', id: 'item-404' }), 'not_found', 'unknown id');
    await rejects(cms.entryHistory({ collection: 'items', id: 'item-02', limit: 0 }), 'bad_request', 'limit 0');
    const reader = createCms({ ...base(t, t.fx.principals.contributor, 'human'), principal: { ...t.fx.principals.contributor, roles: [] } });
    await rejects(reader.entryHistory({ collection: 'items', id: 'item-02' }), 'forbidden', 'no read role');
  });

  function base(t: { fx: HistoryContractFixture; a: RecordAdapter; subject: HistoryContractSubject }, principal: Principal, actor: 'human' | 'ai') {
    return {
      schema: t.fx.schema,
      adapter: createMemoryAdapter(),
      protocol: 'mosto-cms/2' as const,
      records: t.a,
      access: { write: true, actor },
      ...(t.subject.requestFor ? { request: t.subject.requestFor(principal) } : {}),
    };
  }

  return cases.map(([name, fn]) => ({
    name,
    run: async () => {
      const fx = historyContractFixture();
      const subject = await setup(fx);
      const a = subject.adapter;
      if (typeof a.history !== 'function') fail('the adapter has no history');
      const ctxFor = subject.ctxFor ?? ((principal: Principal) => ({ principal }));
      const ed = ctxFor(fx.principals.editor);
      const t: H = {
        fx,
        a,
        c: fx.collection,
        ed,
        subject,
        core: (principal = fx.principals.editor, actor = 'human') =>
          createCms({
            ...base({ fx, a, subject }, principal, actor),
            principal: { ...principal, access: { write: true, actor }, ...(actor === 'ai' ? { onBehalfOf: principal.email } : {}) },
          }),
        raw: async (id, limit = 50) => pageOf(await (a.history as NonNullable<RecordAdapter['history']>)(fx.collection, id, { ...ed, limit })).entries,
        row: (id) => a.get(fx.collection, id, ed),
      };
      try {
        await fn(t);
      } finally {
        await subject.teardown?.();
      }
    },
  }));
}

type ItFn = (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
type DescribeFn = (name: string, fn: () => void) => unknown;

/** Register the history contract with a test runner (same options as `runRecordAdapterContract`). */
export function runRecordHistoryContract(
  setup: HistoryContractSetup,
  runner: { it: ItFn; describe?: DescribeFn; name?: string; timeout?: number },
): void {
  const register = () => {
    for (const c of recordHistoryContract(setup)) runner.it(c.name, c.run, runner.timeout);
  };
  if (runner.describe) runner.describe(runner.name ?? 'record history contract', register);
  else register();
}

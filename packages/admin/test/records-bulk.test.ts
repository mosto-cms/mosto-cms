/**
 * The pure parts of bulk changes in the admin: batches of 50, the report, the
 * reasons shown for each row that was not changed. Fake data only.
 */
import { describe, expect, it } from 'vitest';

import type { BulkItemResult, RecordCollectionInfo } from '@mosto-cms/core';

import { translator } from '../src/i18n.js';
import { BULK_BATCH, confirmText, failureReason, reportText, retryableIds, runBulkAction, type BulkAction } from '../src/records-bulk.js';

const info = {
  key: 'products',
  storage: 'records',
  type: 'list',
  label: 'Products',
  fields: [
    { path: 'name', kind: 'text', label: 'Name' },
    { path: 'code', kind: 'text', label: { en: 'Code', it: 'Codice' } },
    { path: 'online', kind: 'boolean', label: 'Online' },
  ],
  list: { columns: [], search: [], filters: [], sort: { fields: [], default: null }, pageSize: 25 },
  status: { field: 'online', published: true, draft: false },
  bulk: { status: true, fields: [], delete: true, maxItems: 50 },
  capabilities: { query: true, create: true, update: true, delete: true, history: false, permissions: false, bulkUpdate: true, bulkDelete: true, media: false },
} as RecordCollectionInfo;

const t = translator('en');
const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, revision: `r${i}`, values: {}, title: `Item ${i}` }));

describe('runBulkAction', () => {
  it('sends 120 entries as 50 + 50 + 20, each item with its revision, and reports per row', async () => {
    const sent: Array<{ op: string; input: Record<string, unknown> }> = [];
    const client = {
      async call<T>(op: string, input: Record<string, unknown> = {}): Promise<T> {
        sent.push({ op, input });
        const items = input.items as Array<{ id: string }>;
        return { results: items.map((it) => (it.id === 'e7' ? { id: it.id, ok: false, code: 'forbidden', message: 'no' } : { id: it.id, ok: true })), succeeded: 0, failed: 0 } as T;
      },
    };
    const progress: number[] = [];
    const r = await runBulkAction({ client, info, action: { kind: 'status', online: true }, entries: entries(120), t, lang: 'en', locales: ['en'], onProgress: (d) => progress.push(d) });
    expect(BULK_BATCH).toBe(50);
    expect(sent.map((s) => (s.input.items as unknown[]).length)).toEqual([50, 50, 20]);
    expect(sent[0]).toMatchObject({ op: 'updateEntries', input: { collection: 'products', values: { online: true } } });
    expect((sent[0]!.input.items as unknown[])[3]).toEqual({ id: 'e3', baseRevision: 'r3' });
    expect(progress).toEqual([50, 100, 120]);
    expect(r).toMatchObject({ count: 120, ok: 119, failures: [{ id: 'e7', title: 'Item 7', code: 'forbidden', reason: 'you are not allowed to change it' }] });
  });

  it('stops after a batch that lost the session: the rest is reported, not sent', async () => {
    let calls = 0;
    const client = {
      async call<T>(_op: string, input: Record<string, unknown> = {}): Promise<T> {
        calls++;
        const items = input.items as Array<{ id: string }>;
        return { results: items.map((it) => ({ id: it.id, ok: false, code: 'unauthorized', message: 'x' })) } as T;
      },
    };
    const r = await runBulkAction({ client, info, action: { kind: 'delete' }, entries: entries(70), t, lang: 'en', locales: ['en'] });
    expect(calls).toBe(1);
    expect(r.failures).toHaveLength(70);
    expect(retryableIds(r)).toEqual([]);
  });
});

describe('texts', () => {
  const ctx = (action: BulkAction) => ({ action, fields: info.fields, t, lang: 'en', locales: ['en'] });
  const fail = (code: string, extra: Partial<Extract<BulkItemResult, { ok: false }>> = {}) => ({ id: 'x', ok: false as const, code: code as never, message: 'm', ...extra });

  it('says why each row was not changed, in plain words', () => {
    const upd: BulkAction = { kind: 'status', online: false };
    expect(failureReason(fail('conflict'), ctx(upd))).toBe('someone else changed it meanwhile');
    expect(failureReason(fail('forbidden'), ctx(upd))).toBe('you are not allowed to change it');
    expect(failureReason(fail('forbidden'), ctx({ kind: 'delete' }))).toBe('you are not allowed to delete it');
    expect(failureReason(fail('conflict', { reason: 'referenced' }), ctx({ kind: 'delete' }))).toBe('other items still point to it');
    expect(failureReason(fail('not_found'), ctx(upd))).toBe('it no longer exists, or you cannot see it');
    expect(failureReason(fail('validation_failed', { issues: [{ path: 'code', code: 'unique', message: 'x' }] }), ctx(upd))).toBe('Code: Already used by another entry: choose another value.');
    expect(failureReason(fail('internal'), ctx(upd))).toBe('it could not be saved');
  });

  it('confirmation and summary, one and many, English and Italian', () => {
    expect(confirmText(info, { kind: 'status', online: true }, 1, t, 'en', ['en']).title).toBe('Put 1 item online?');
    expect(confirmText(info, { kind: 'delete' }, 3, t, 'en', ['en'])).toMatchObject({ title: 'Delete 3 items?', tone: 'danger' });
    expect(confirmText(info, { kind: 'field', field: 'code', value: 'A', valueLabel: 'A' }, 2, translator('it'), 'it', ['it']).title).toBe('Impostare Codice su “A” per 2 elementi?');
    const report = { action: { kind: 'delete' } as BulkAction, count: 3, ok: 2, failures: [{ id: 'x', title: 'X', code: 'forbidden', reason: 'r' }] };
    expect(reportText(report, t)).toBe('2 of 3 deleted. These were not deleted:');
    expect(reportText({ ...report, ok: 3, failures: [] }, translator('it'))).toBe('3 elementi eliminati.');
    expect(reportText({ ...report, ok: 0 }, t)).toBe('Nothing was changed:');
  });
});

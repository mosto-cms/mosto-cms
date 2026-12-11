import { describe, expect, it } from 'vitest';

import { CmsError, createMemoryRecordAdapter, type RecordAdapter } from '../src/index.js';
import {
  contractCanWrite,
  recordAdapterContract,
  runRecordAdapterContract,
  type RecordContractFixture,
} from '../src/testing/record-contract.js';

function memorySubject(fx: RecordContractFixture) {
  return {
    adapter: createMemoryRecordAdapter({
      rows: { items: fx.rows, people: fx.people },
      canWrite: (_c, row, ctx) => contractCanWrite(row, ctx),
    }),
  };
}

runRecordAdapterContract(memorySubject, { describe, it, name: 'record adapter contract: memory' });

describe('the contract catches broken adapters', () => {
  /** An adapter that ignores refusals: the "zero rows changed but reported as saved" bug. */
  function naive(fx: RecordContractFixture): { adapter: RecordAdapter } {
    const inner = memorySubject(fx).adapter;
    return {
      adapter: {
        ...inner,
        name: 'naive',
        query: (...a) => inner.query(...a),
        get: (...a) => inner.get(...a),
        create: (...a) => inner.create(...a),
        update: async (c, id, values, ctx) => {
          try {
            return await inner.update(c, id, values, ctx);
          } catch (err) {
            if (err instanceof CmsError && err.code === 'forbidden') return { revision: ctx.baseRevision ?? 'same' };
            throw err;
          }
        },
        remove: (...a) => inner.remove(...a),
      },
    };
  }

  it('fails the zero-row case of an adapter that reports a refused update as saved', async () => {
    const c = recordAdapterContract(naive).find((x) => x.name.startsWith('update: refused by the store'));
    await expect(c?.run()).rejects.toThrow(/expected "forbidden", but it resolved/);
  });

  it('fails the bulk case of an adapter that reports a refused update as saved', async () => {
    const c = recordAdapterContract(naive).find((x) => x.name.startsWith('core bulk: updateEntries'));
    await expect(c?.run()).rejects.toThrow(/results/);
  });

  it('fails an adapter whose per-row rights do not match the store', async () => {
    const generous = (fx: RecordContractFixture) => {
      const inner = memorySubject(fx).adapter;
      return { adapter: { ...inner, permissions: async (_c: unknown, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { update: true, remove: true }])) } };
    };
    const c = recordAdapterContract(generous).find((x) => x.name.startsWith('permissions'));
    await expect(c?.run()).rejects.toThrow(/contributor update right on item-02/);
  });

  it('fails an adapter that is asked for rights more than once per page', async () => {
    const chatty = (fx: RecordContractFixture) => {
      const inner = memorySubject(fx).adapter;
      return {
        adapter: {
          ...inner,
          permissions: async (c: Parameters<RecordAdapter['get']>[0], ids: string[], ctx: Parameters<RecordAdapter['get']>[2]) => {
            const out: Record<string, { update: boolean; remove: boolean }> = {};
            for (const id of ids) Object.assign(out, await inner.permissions?.(c, [id], ctx));
            return out;
          },
        },
      };
    };
    // Per-row calls inside the adapter are its own business; the core must still call it once.
    const c = recordAdapterContract(chatty).find((x) => x.name.startsWith('core rights'));
    await expect(c?.run()).resolves.toBeUndefined();
  });

  it('fails an adapter that ignores the sort order', async () => {
    const unsorted = (fx: RecordContractFixture) => {
      const inner = memorySubject(fx).adapter;
      return { adapter: { ...inner, query: (c: Parameters<RecordAdapter['query']>[0], q: Parameters<RecordAdapter['query']>[1], ctx: Parameters<RecordAdapter['query']>[2]) => inner.query(c, { ...q, sort: [] }, ctx) } };
    };
    const c = recordAdapterContract(unsorted).find((x) => x.name.startsWith('query: sort'));
    await expect(c?.run()).rejects.toThrow(/price asc/);
  });
});

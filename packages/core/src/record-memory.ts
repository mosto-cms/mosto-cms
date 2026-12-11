/**
 * In-memory record adapter, for tests, demos and docs. It behaves like a small
 * database table with row-level security: rows the caller may not read are
 * invisible, rows they may not write refuse updates and deletes with
 * `forbidden` (never a silent "saved"), and every update moves the revision.
 */
import { CmsError } from './errors.js';
import type {
  Ctx,
  Filter,
  Query,
  RecordAdapter,
  RecordEntry,
  RecordHistoryEntry,
  RecordValue,
  Values,
} from './records.js';
import { recordListConfig, type RecordCollectionDef } from './schema.js';

type Row = { id: string; values: Values; revision: string };

export type MemoryRecordAdapterOptions = {
  /** Initial rows per collection key. */
  rows?: Record<string, Array<{ id: string; values: Values }>>;
  /** Row-level read rule (like an RLS select policy). Default: everyone reads everything. */
  canRead?(c: RecordCollectionDef, row: { id: string; values: Values }, ctx: Ctx): boolean;
  /**
   * Row-level write rule (like RLS update/insert/delete policies). `row` is
   * the stored row, or for a create the new values with `id: null`. An update
   * must pass it twice: on the stored row and on the row as it would become
   * (like Postgres `USING` and `WITH CHECK`).
   * Default: everyone writes everything.
   */
  canWrite?(c: RecordCollectionDef, row: { id: string | null; values: Values }, ctx: Ctx, op: 'create' | 'update' | 'remove'): boolean;
  /** Id of a new row. Default: `<collection>-<n>`. */
  newId?(c: RecordCollectionDef, n: number): string;
};

export type MemoryRecordAdapter = RecordAdapter & {
  /** A copy of a collection's rows (including the ones nobody may read), for assertions. */
  rows(collection: string): Array<{ id: string; values: Values; revision: string }>;
  /** Count of calls per method, for tests that prove a call never reached the store. */
  readonly calls: Record<'query' | 'get' | 'create' | 'update' | 'remove' | 'permissions' | 'history', number>;
};

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return 1; // nulls last
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a ? 1 : -1;
  return String(a) < String(b) ? -1 : 1;
}

function matches(values: Values, f: Filter): boolean {
  const v = values[f.field] ?? null;
  switch (f.op) {
    case 'eq':
      return f.value === null ? v === null : v === f.value;
    case 'in':
      return (f.value as unknown[]).includes(v);
    case 'gte':
      return v !== null && compare(v, f.value) >= 0;
    case 'lte':
      return v !== null && compare(v, f.value) <= 0;
    case 'range':
      return (
        v !== null &&
        (f.value.min === undefined || compare(v, f.value.min) >= 0) &&
        (f.value.max === undefined || compare(v, f.value.max) <= 0)
      );
  }
}

function encodeCursor(offset: number): string {
  return `o${offset.toString(36)}`;
}

function decodeCursor(cursor: string): number {
  const m = /^o([0-9a-z]+)$/.exec(cursor);
  if (!m) throw new CmsError('bad_request', 'invalid cursor');
  return parseInt(m[1] as string, 36);
}

export function createMemoryRecordAdapter(options: MemoryRecordAdapterOptions = {}): MemoryRecordAdapter {
  const tables = new Map<string, Row[]>();
  const log = new Map<string, RecordHistoryEntry[]>();
  let revisionCounter = 0;
  let idCounter = 0;
  const calls = { query: 0, get: 0, create: 0, update: 0, remove: 0, permissions: 0, history: 0 };
  const nextRevision = () => `rev-${++revisionCounter}`;
  const canRead = (c: RecordCollectionDef, row: Row, ctx: Ctx) => options.canRead?.(c, { id: row.id, values: structuredClone(row.values) }, ctx) ?? true;
  const canWrite = (c: RecordCollectionDef, row: { id: string | null; values: Values }, ctx: Ctx, op: 'create' | 'update' | 'remove') =>
    options.canWrite?.(c, structuredClone(row), ctx, op) ?? true;

  for (const [key, rows] of Object.entries(options.rows ?? {})) {
    tables.set(key, rows.map((r) => ({ id: r.id, values: structuredClone(r.values), revision: nextRevision() })));
  }
  const table = (c: RecordCollectionDef): Row[] => {
    let t = tables.get(c.key);
    if (!t) tables.set(c.key, (t = []));
    return t;
  };
  const toEntry = (row: Row): RecordEntry => ({ id: row.id, values: structuredClone(row.values), revision: row.revision });
  const actorOf = (ctx: Ctx): RecordHistoryEntry['actor'] => ({
    id: ctx.principal.id,
    email: ctx.principal.email,
    name: ctx.principal.name,
    via: ctx.principal.via,
    ...(ctx.principal.access.actor === 'ai' ? { ai: true } : {}),
    ...(ctx.principal.onBehalfOf ? { onBehalfOf: ctx.principal.onBehalfOf } : {}),
  });
  const record = (c: RecordCollectionDef, id: string, entry: RecordHistoryEntry) => {
    const k = `${c.key}\n${id}`;
    log.set(k, [entry, ...(log.get(k) ?? [])]);
  };
  const date = () => new Date(Date.UTC(2026, 0, 1, 0, 0, revisionCounter)).toISOString();

  /** The zero-row diagnosis a database adapter does after an UPDATE/DELETE that matched nothing. */
  function writable(c: RecordCollectionDef, id: string, ctx: Ctx & { baseRevision?: string }, op: 'update' | 'remove'): Row {
    const row = table(c).find((r) => r.id === id);
    if (!row || !canRead(c, row, ctx)) throw new CmsError('not_found', `no entry "${id}" in "${c.key}"`);
    if (ctx.baseRevision !== undefined && ctx.baseRevision !== row.revision) {
      throw new CmsError('conflict', `entry "${id}" of "${c.key}" changed since it was read`, {
        id,
        expected: ctx.baseRevision,
        current: row.revision,
      });
    }
    if (!canWrite(c, row, ctx, op)) {
      throw new CmsError('forbidden', `you may not ${op === 'remove' ? 'delete' : 'change'} entry "${id}" of "${c.key}"`, { id });
    }
    return row;
  }

  const adapter: MemoryRecordAdapter = {
    name: 'memory-records',
    calls,

    async query(c, q: Query, ctx) {
      calls.query++;
      let rows = table(c).filter((r) => canRead(c, r, ctx));
      if (q.search) {
        const needle = q.search.toLowerCase();
        const fields = recordListConfig(c).search;
        rows = rows.filter((r) =>
          fields.some((f) => {
            const v = r.values[f];
            return typeof v === 'string' && v.toLowerCase().includes(needle);
          }),
        );
      }
      for (const f of q.filters) rows = rows.filter((r) => matches(r.values, f));
      rows = [...rows].sort((a, b) => {
        for (const s of q.sort) {
          const d = compare(a.values[s.field] ?? null, b.values[s.field] ?? null);
          if (d !== 0) return s.dir === 'asc' ? d : -d;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const offset = q.cursor ? decodeCursor(q.cursor) : 0;
      const page = rows.slice(offset, offset + q.limit);
      const more = offset + q.limit < rows.length;
      return {
        entries: page.map(toEntry),
        ...(q.withTotal ? { total: rows.length } : {}),
        ...(more ? { next: encodeCursor(offset + q.limit) } : {}),
      };
    },

    async get(c, id, ctx) {
      calls.get++;
      const row = table(c).find((r) => r.id === id);
      return row && canRead(c, row, ctx) ? toEntry(row) : null;
    },

    async create(c, values, ctx) {
      calls.create++;
      if (!canWrite(c, { id: null, values }, ctx, 'create')) {
        throw new CmsError('forbidden', `you may not create entries in "${c.key}"`);
      }
      const id = options.newId ? options.newId(c, ++idCounter) : `${c.key}-${++idCounter}`;
      if (table(c).some((r) => r.id === id)) throw new CmsError('conflict', `entry "${id}" already exists`);
      const row: Row = { id, values: structuredClone(values), revision: nextRevision() };
      table(c).push(row);
      record(c, id, {
        revision: row.revision,
        date: date(),
        op: 'create',
        actor: actorOf(ctx),
        changes: Object.entries(values).map(([path, after]) => ({ path, before: null, after })),
      });
      return { id, revision: row.revision };
    },

    async update(c, id, values, ctx) {
      calls.update++;
      const row = writable(c, id, ctx, 'update');
      // Like a database's WITH CHECK: the row as it would be after the update must pass the rule too.
      if (!canWrite(c, { id, values: { ...row.values, ...values } }, ctx, 'update')) {
        throw new CmsError('forbidden', `you may not change entry "${id}" of "${c.key}" this way`, { id });
      }
      const changes = Object.entries(values).map(([path, after]) => ({
        path,
        before: (row.values[path] ?? null) as RecordValue,
        after,
      }));
      row.values = { ...row.values, ...structuredClone(values) };
      row.revision = nextRevision();
      record(c, id, { revision: row.revision, date: date(), op: 'update', actor: actorOf(ctx), changes });
      return { revision: row.revision };
    },

    async remove(c, id, ctx) {
      calls.remove++;
      writable(c, id, ctx, 'remove');
      tables.set(c.key, table(c).filter((r) => r.id !== id));
      record(c, id, { date: date(), op: 'delete', actor: actorOf(ctx) });
    },

    async permissions(c, ids, ctx) {
      calls.permissions++;
      const out: Record<string, { update: boolean; remove: boolean }> = {};
      for (const id of ids) {
        const row = table(c).find((r) => r.id === id);
        if (!row || !canRead(c, row, ctx)) continue;
        out[id] = { update: canWrite(c, row, ctx, 'update'), remove: canWrite(c, row, ctx, 'remove') };
      }
      return out;
    },

    async history(c, id, ctx) {
      calls.history++;
      const row = table(c).find((r) => r.id === id);
      if (row && !canRead(c, row, ctx)) return [];
      return structuredClone((log.get(`${c.key}\n${id}`) ?? []).slice(0, ctx.limit));
    },

    rows(collection) {
      return structuredClone(tables.get(collection) ?? []);
    },
  };
  return adapter;
}


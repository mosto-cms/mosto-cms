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
  MediaAdapter,
  MediaItem,
  Query,
  RecordAdapter,
  RecordEntry,
  RecordHistoryEntry,
  RecordValue,
  Values,
} from './records.js';
import { recordListConfig, type FieldDef, type RecordCollectionDef } from './schema.js';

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
  /**
   * Store photos of `gallery` fields (a `MediaAdapter` as `adapter.media`).
   * `true`, or options: initial photos per collection → record id → field
   * (`{ id?, alt? }`, a small fake file is stored for each), and the public
   * URL of a stored file (default `/media/<path>`). Writes follow `canWrite`
   * with op `update` on the parent record, like a storage policy that checks it.
   */
  media?:
    | boolean
    | {
        /** `url`: a fixed address for a seeded photo (e.g. a static file of the demo). */
        photos?: Record<string, Record<string, Record<string, Array<{ id?: string; alt?: string | null; url?: string }>>>>;
        url?(path: string): string;
      };
};

/** A stored photo row of the memory adapter. */
export type MemoryMediaRow = { id: string; path: string; position: number; alt: string | null };

export type MemoryRecordAdapter = RecordAdapter & {
  /** A copy of a collection's rows (including the ones nobody may read), for assertions. */
  rows(collection: string): Array<{ id: string; values: Values; revision: string }>;
  /** Count of calls per method, for tests that prove a call never reached the store. */
  readonly calls: Record<'query' | 'get' | 'create' | 'update' | 'remove' | 'permissions' | 'history', number>;
  /** Paths of the stored files (photos), sorted. */
  objects(): string[];
  /** The bytes of a stored file (uploads only; seeded photos have none), e.g. to serve it in a demo. */
  object(path: string): { bytes: Uint8Array; contentType: string } | null;
  /** Photo rows of one gallery, in stored order (including positions as stored). */
  mediaRows(collection: string, id: string, field: string): MemoryMediaRow[];
  /** Make the next photo step fail as a store would: the file step or the row step (tests of compensation and partial failures). */
  failNextMedia(step: 'file' | 'row', code?: 'forbidden' | 'internal'): void;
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

  /* ------------------------------- photos ------------------------------- */
  const mediaOpts = options.media === true ? {} : options.media || null;
  const objects = new Map<string, { size: number; bytes?: Uint8Array; contentType?: string }>();
  const fixedUrls = new Map<string, string>();
  const galleries = new Map<string, MemoryMediaRow[]>();
  let mediaCounter = 0;
  let fault: { step: 'file' | 'row'; code: 'forbidden' | 'internal' } | null = null;
  const gKey = (c: string, id: string, f: string) => `${c}\n${id}\n${f}`;
  const gallery = (c: RecordCollectionDef, id: string, f: FieldDef): MemoryMediaRow[] => {
    const k = gKey(c.key, id, f.path);
    let g = galleries.get(k);
    if (!g) galleries.set(k, (g = []));
    return g;
  };
  const urlOf = (path: string) => fixedUrls.get(path) ?? (mediaOpts && 'url' in mediaOpts && mediaOpts.url ? mediaOpts.url(path) : `/media/${path}`);
  const ordered = (g: MemoryMediaRow[]) => [...g].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const toItem = (r: MemoryMediaRow, i: number): MediaItem => ({ id: r.id, url: urlOf(r.path), alt: r.alt, position: i });
  const takeFault = (step: 'file' | 'row') => {
    if (fault?.step !== step) return;
    const f = fault;
    fault = null;
    throw new CmsError(f.code, f.code === 'forbidden' ? `the store refused the ${step}` : `the ${step} step failed`);
  };
  /** The parent record, visible and writable (like a storage policy that checks the parent row). */
  const mediaParent = (c: RecordCollectionDef, id: string, ctx: Ctx, write: boolean): Row => {
    const row = table(c).find((r) => r.id === id);
    if (!row || !canRead(c, row, ctx)) throw new CmsError('not_found', `no entry "${id}" in "${c.key}"`);
    if (write && !canWrite(c, row, ctx, 'update')) throw new CmsError('forbidden', `you may not change the photos of entry "${id}" of "${c.key}"`, { id });
    return row;
  };
  const newMediaId = () => `photo-${(++mediaCounter).toString().padStart(4, '0')}`;
  if (mediaOpts && 'photos' in mediaOpts && mediaOpts.photos) {
    for (const [ck, byId] of Object.entries(mediaOpts.photos)) {
      for (const [rid, byField] of Object.entries(byId)) {
        for (const [fp, list] of Object.entries(byField)) {
          const g: MemoryMediaRow[] = [];
          list.forEach((p, i) => {
            const id = p.id ?? newMediaId();
            const path = `${ck}/${rid}/${id}.jpg`;
            objects.set(path, { size: 3 });
            if (p.url) fixedUrls.set(path, p.url);
            g.push({ id, path, position: i, alt: p.alt ?? null });
          });
          galleries.set(gKey(ck, rid, fp), g);
        }
      }
    }
  }

  const media: MediaAdapter | undefined = mediaOpts
    ? {
        name: 'memory-media',
        async list(c, f, id, ctx) {
          mediaParent(c, id, ctx, false);
          return ordered(gallery(c, id, f)).map(toItem);
        },
        async covers(c, f, ids, ctx) {
          const out: Record<string, MediaItem> = {};
          for (const id of ids) {
            const row = table(c).find((r) => r.id === id);
            if (!row || !canRead(c, row, ctx)) continue;
            const first = ordered(gallery(c, id, f))[0];
            if (first) out[id] = toItem(first, 0);
          }
          return out;
        },
        async upload(c, f, id, file, ctx) {
          mediaParent(c, id, ctx, true);
          const mediaId = newMediaId();
          const path = `${c.key}/${id}/${globalThis.crypto.randomUUID()}.${file.ext}`;
          takeFault('file');
          objects.set(path, { size: file.size, bytes: file.bytes.slice(), contentType: file.contentType });
          try {
            takeFault('row');
          } catch (err) {
            objects.delete(path); // compensation: no orphan file
            throw err;
          }
          const g = gallery(c, id, f);
          const position = g.reduce((m, r) => Math.max(m, r.position + 1), 0);
          g.push({ id: mediaId, path, position, alt: file.alt });
          return { id: mediaId, url: urlOf(path), alt: file.alt, position: ordered(g).findIndex((r) => r.id === mediaId) };
        },
        async reorder(c, f, id, ids, ctx) {
          mediaParent(c, id, ctx, true);
          const g = gallery(c, id, f);
          if (ids.length !== g.length || !ids.every((x) => g.some((r) => r.id === x))) {
            throw new CmsError('conflict', 'the photos changed since they were read', { reason: 'media_changed' });
          }
          takeFault('row');
          ids.forEach((x, i) => {
            (g.find((r) => r.id === x) as MemoryMediaRow).position = i;
          });
        },
        async update(c, f, id, mediaId, patch, ctx) {
          mediaParent(c, id, ctx, true);
          const r = gallery(c, id, f).find((x) => x.id === mediaId);
          if (!r) throw new CmsError('not_found', `no photo "${mediaId}"`);
          takeFault('row');
          r.alt = patch.alt;
        },
        async remove(c, f, id, mediaId, ctx) {
          mediaParent(c, id, ctx, true);
          const g = gallery(c, id, f);
          const r = g.find((x) => x.id === mediaId);
          if (!r) throw new CmsError('not_found', `no photo "${mediaId}"`);
          takeFault('file'); // nothing done yet: the plain error
          objects.delete(r.path); // the file FIRST
          try {
            takeFault('row');
          } catch (err) {
            throw new CmsError('partial_failure', 'the file was deleted but its row was not', {
              done: ['file'],
              failed: ['row'],
              cause: (err as CmsError).code,
            });
          }
          g.splice(g.indexOf(r), 1);
        },
        async clear(c, f, id, ctx) {
          mediaParent(c, id, ctx, true);
          const g = gallery(c, id, f);
          takeFault('file');
          for (const r of g) objects.delete(r.path);
          const removed = g.length;
          g.length = 0;
          return { removed };
        },
      }
    : undefined;

  const adapter: MemoryRecordAdapter = {
    name: 'memory-records',
    calls,
    ...(media ? { media } : {}),
    objects() {
      return [...objects.keys()].sort();
    },
    object(path) {
      const o = objects.get(path);
      return o?.bytes ? { bytes: o.bytes.slice(), contentType: o.contentType ?? 'application/octet-stream' } : null;
    },
    mediaRows(collection, id, field) {
      return structuredClone(galleries.get(gKey(collection, id, field)) ?? []);
    },
    failNextMedia(step, code = 'forbidden') {
      fault = { step, code };
    },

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
      // Photo rows cascade with their record (the files are the caller's job: `media.clear` first).
      for (const k of [...galleries.keys()]) if (k.startsWith(`${c.key}\n${id}\n`)) galleries.delete(k);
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


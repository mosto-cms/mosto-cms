/**
 * `createSupabaseRecordAdapter`: record collections on the host's own
 * Supabase (PostgREST) tables, through the signed-in user's own client, so
 * row-level security decides row by row.
 */
import {
  auditOf,
  CmsError,
  HISTORY_OPS,
  historyChanges,
  historyDiff,
  isCmsError,
  mediaHistoryDiff,
  readMediaHistory,
  warn,
  type CmsErrorCode,
  type RecordHistoryEntry,
  type RecordHistoryOp,
  type Ctx,
  type FieldDef,
  type Filter,
  type MostoCmsSchema,
  type QueryResult,
  type RecordAdapter,
  type RecordCollectionDef,
  type RecordEntry,
  type RecordRights,
  type RecordValue,
  type Values,
} from '@mosto-cms/core';
import type { PostgrestClientLike, PostgrestErrorLike, PostgrestFilterLike, PostgrestResponseLike, SupabaseLike } from './client.js';
import { assertNotServiceRole } from './guard.js';
import { isIdentifier, resolveMappings, type ResolvedMapping, type ScopeValue, type SupabaseCollectionMapping } from './mapping.js';
import { decodeHistoryCursor, encodeHistoryCursor, scopeJson, type SupabaseHistoryOptions } from './history.js';
import { createSupabaseMedia } from './media.js';
import {
  quoteValue,
  applyIn,
  applySearch,
  decodeCursor,
  encodeCursor,
  keysetFilter,
  sortSignature,
  type CursorValue,
  type SortKey,
} from './postgrest.js';

type MaybePromise<T> = T | Promise<T>;

export type AdapterOp =
  | 'query'
  | 'get'
  | 'create'
  | 'update'
  | 'remove'
  | 'permissions'
  | 'mediaList'
  | 'mediaCovers'
  | 'mediaUpload'
  | 'mediaReorder'
  | 'mediaUpdate'
  | 'mediaRemove'
  | 'mediaClear'
  | 'history'
  | 'historyWrite';

/** What `onError` gets besides the raw error. */
export type StoreErrorInfo = {
  op: AdapterOp;
  collection: string;
  /** The Postgres or PostgREST code, when there is one. */
  code?: string;
  /** The code the caller got, or undefined for a warning (the call succeeded). */
  returned?: CmsErrorCode;
};

export type SupabaseRecordAdapterOptions = {
  /**
   * Called on every adapter call: the SIGNED-IN USER'S OWN client, so the
   * database's row-level security applies (`@supabase/ssr`'s
   * `createServerClient` with the request's cookies, or `createClient` with the
   * user's access token). Never a service-role client: the adapter refuses one
   * when it can tell.
   */
  client: (ctx: Ctx) => MaybePromise<SupabaseLike>;
  /** The site schema: every mapping is checked against it when the adapter is created. */
  schema: MostoCmsSchema;
  /** One mapping per record collection of the schema, keyed by collection key. */
  collections: Record<string, SupabaseCollectionMapping>;
  /**
   * Server-side log of store failures (the raw PostgREST error stays here; the
   * caller only gets a typed code and a generic message). Default: console.error.
   */
  onError?: (error: unknown, info: StoreErrorInfo) => void;
  /** Adapter name in messages. Default "supabase". */
  name?: string;
  /**
   * Record history for every mapped collection (a collection's own `history`
   * overrides it, `false` turns it off): after EVERY successful write, one row
   * in this append-only table, inserted with the user's own client. A failed
   * insert never undoes the write: the result warns `history_failed` and
   * `onError` is called (op `historyWrite`). See the README, "Record history".
   */
  history?: SupabaseHistoryOptions;
};

type Row = Record<string, unknown>;

const INVALID_INPUT = new Set(['22P02', '22007', '22008', '22003', '22001', '22023']);

function defaultOnError(error: unknown, info: StoreErrorInfo): void {
  const e = error as { message?: unknown; code?: unknown };
  const what = info.returned ? `failed (${info.returned})` : 'warning';
  console.error(
    `[mosto-cms] adapter-supabase ${info.op} on "${info.collection}" ${what}:`,
    typeof e?.code === 'string' ? e.code : '',
    typeof e?.message === 'string' ? e.message : String(error),
  );
}

/** Small stable hash, for the revision of read-only relation targets. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `h${(h >>> 0).toString(36)}`;
}

/**
 * Columns named by a constraint error (unique, foreign key), in key order:
 * from `details` when Postgres lists them, else from the constraint name in
 * the message (`<table>_<col>_<col>_key`, `_fkey`…), matched against the
 * mapping's columns, longest first. Empty when nothing can be told.
 */
export function constraintColumns(e: PostgrestErrorLike | null, m: Pick<ResolvedMapping, 'table' | 'columnOf'>): string[] {
  const listed = /Key \(([^)]+)\)=/.exec(e?.details ?? '')?.[1];
  if (listed) return listed.split(',').map((c) => c.trim()).filter(Boolean);
  const name = /constraint "([^"]+)"/.exec(e?.message ?? '')?.[1];
  if (!name) return [];
  let rest = name.startsWith(`${m.table}_`) ? name.slice(m.table.length + 1) : name;
  rest = rest.replace(/_(key|fkey|pkey|idx|index|unique|uniq|uq|ukey)$/, '');
  const hits: Array<[number, string]> = [];
  // Mapped column names are plain identifiers (checked), so they are safe in a pattern.
  for (const col of [...new Set(m.columnOf.values())].sort((a, b) => b.length - a.length)) {
    const hit = new RegExp(`(^|_)${col}(?=_|$)`).exec(rest);
    if (!hit) continue;
    const at = hit.index + (hit[1] ?? '').length;
    hits.push([at, col]);
    rest = rest.slice(0, at) + '#'.repeat(col.length) + rest.slice(at + col.length);
  }
  return hits.sort((a, b) => a[0] - b[0]).map(([, col]) => col);
}

/* ------------------------------- values ------------------------------- */

/** A database value as the protocol wants it for this field. */
export function fromColumn(field: FieldDef, raw: unknown): RecordValue {
  if (raw === null || raw === undefined) return null;
  switch (field.kind) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      return Number.isFinite(n) ? n : null;
    }
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      if (raw === 't' || raw === 'true') return true;
      if (raw === 'f' || raw === 'false') return false;
      return null;
    case 'date': {
      const s = raw instanceof Date ? raw.toISOString() : typeof raw === 'string' ? raw : null;
      if (s === null) return null;
      if (field.time) return s;
      return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
    }
    case 'list':
    case 'imageList':
      return Array.isArray(raw) ? raw.map((v) => (v == null ? '' : String(v))) : null;
    default:
      if (typeof raw === 'string') return raw;
      if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') return String(raw);
      return null;
  }
}

/* ------------------------------- adapter ------------------------------- */

export function createSupabaseRecordAdapter(options: SupabaseRecordAdapterOptions): RecordAdapter {
  if (options == null || typeof options.client !== 'function') {
    throw new Error('@mosto-cms/adapter-supabase: options.client must be a function (ctx) => the signed-in user\'s Supabase client');
  }
  const mappings = resolveMappings(options.schema, options.collections, options.history);
  const name = options.name ?? 'supabase';
  const onError = options.onError ?? defaultOnError;

  const report = (error: unknown, info: StoreErrorInfo) => {
    try {
      onError(error, info);
    } catch {
      // A failing logger never changes the answer.
    }
  };

  function mappingOf(c: RecordCollectionDef): ResolvedMapping {
    const m = mappings.get(c.key);
    if (!m) throw new CmsError('not_found', `the ${name} adapter has no mapping for "${c.key}"`);
    return m;
  }

  function writable(c: RecordCollectionDef): ResolvedMapping {
    const m = mappingOf(c);
    if (m.readOnly) {
      throw new CmsError('unsupported', `"${c.key}" is read-only here (a relation target): map it in collections to edit it`);
    }
    return m;
  }

  async function clientFor(ctx: Ctx, op: AdapterOp, m: ResolvedMapping): Promise<PostgrestClientLike> {
    let client: unknown;
    try {
      client = await options.client(ctx);
    } catch (err) {
      if (isCmsError(err)) throw err;
      report(err, { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'could not open the database for this request');
    }
    try {
      assertNotServiceRole(client);
    } catch (err) {
      report(err, { op, collection: m.key, returned: 'internal' });
      throw err;
    }
    if (client == null || typeof (client as { from?: unknown }).from !== 'function') {
      const err = new Error('options.client returned something that is not a Supabase client (no from())');
      report(err, { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the record adapter is misconfigured');
    }
    return client as PostgrestClientLike;
  }

  async function scopeOf(m: ResolvedMapping, ctx: Ctx, op: AdapterOp): Promise<Array<[string, ScopeValue]>> {
    if (!m.scope) return [];
    let s: unknown;
    try {
      s = await m.scope(ctx);
    } catch (err) {
      if (isCmsError(err)) throw err;
      report(err, { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'could not resolve the scope of this request');
    }
    const ok =
      s != null &&
      typeof s === 'object' &&
      !Array.isArray(s) &&
      Object.entries(s).every(
        ([k, v]) => isIdentifier(k) && (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))),
      );
    if (!ok) {
      report(new Error('scope() must return { column: string | number | boolean } with plain column names and no null'), {
        op,
        collection: m.key,
        returned: 'internal',
      });
      throw new CmsError('internal', 'the record adapter is misconfigured');
    }
    return Object.entries(s as Record<string, ScopeValue>);
  }

  function applyScope(b: PostgrestFilterLike, scope: Array<[string, ScopeValue]>): PostgrestFilterLike {
    for (const [col, v] of scope) b = b.eq(col, v);
    return b;
  }

  /** Every failure of the store becomes a typed CmsError with a generic message; the raw error goes to onError. */
  function storeError(e: PostgrestErrorLike | null, status: number | undefined, op: AdapterOp, m: ResolvedMapping): CmsError {
    const code = e?.code ?? '';
    const fieldOfColumn = (col: string | undefined) => {
      if (!col) return undefined;
      for (const [path, c] of m.columnOf) if (c === col) return path;
      return undefined;
    };
    // The field a constraint error is about: the first MAPPED column of the key (a composite key
    // often starts with a scope column, `account_id, slug`). Postgres names the columns in
    // `details` (`Key (a, b)=(…)`), but Supabase hides them (`details` null, or "Key is not
    // present in table …"); then they are read from the constraint name in the message, which
    // Postgres builds as `<table>_<columns>_key` / `_fkey` by default. Best effort: no match →
    // no field.
    const keyField = () => constraintColumns(e, m).map(fieldOfColumn).find((p) => p !== undefined);
    let out: CmsError;
    if (code === '42501') {
      out = new CmsError('forbidden', op === 'create' ? `you may not create this entry in "${m.key}"` : `you may not do this on "${m.key}"`);
    } else if (/^PGRST30[0-9]$/.test(code) || status === 401) {
      out = new CmsError('unauthorized', 'your session is not valid any more: sign in again');
    } else if (code === '23505') {
      const path = keyField();
      out = path
        ? new CmsError('validation_failed', `"${path}" is already used by another entry`, {
            collection: m.key,
            issues: [{ path, code: 'unique', message: 'is already used by another entry' }],
          })
        : new CmsError('conflict', `an entry with the same unique values already exists in "${m.key}"`, { reason: 'unique' });
    } else if (code === '23503') {
      const path = op === 'remove' ? undefined : keyField();
      out =
        op === 'remove'
          ? new CmsError('conflict', 'other entries still point to this entry', { reason: 'referenced' })
          : path
            ? new CmsError('validation_failed', `"${path}" points to an entry that does not exist`, {
                collection: m.key,
                issues: [{ path, code: 'option', message: 'points to an entry that does not exist' }],
              })
            : new CmsError('bad_request', 'a value points to an entry that does not exist');
    } else if (code === '23502') {
      const path = fieldOfColumn(/column "([^"]+)"/.exec(e?.message ?? '')?.[1]);
      out = path
        ? new CmsError('validation_failed', `"${path}" is required`, { collection: m.key, issues: [{ path, code: 'required', message: 'is required' }] })
        : new CmsError('bad_request', 'a value the database requires is missing');
    } else if (code === '23514' || code === '23P01' || INVALID_INPUT.has(code)) {
      out = new CmsError('bad_request', 'a value was refused by the database');
    } else if (code === '40001' || code === '40P01') {
      out = new CmsError('conflict', 'the database was busy with another change: try again', { reason: 'retry' });
    } else if (code === '57014') {
      out = new CmsError('internal', 'the database took too long to answer');
    } else {
      out = new CmsError('internal', 'the database refused the request');
    }
    report(e ?? new Error(`HTTP ${status ?? '?'} with no error body`), { op, collection: m.key, code: code || undefined, returned: out.code });
    return out;
  }

  /** Await a builder; network failures and odd answers become `internal`. */
  async function run(p: { then: PostgrestFilterLike['then'] }, op: AdapterOp, m: ResolvedMapping): Promise<PostgrestResponseLike> {
    let res: PostgrestResponseLike;
    try {
      res = (await (p as PromiseLike<PostgrestResponseLike>)) as PostgrestResponseLike;
    } catch (err) {
      if (isCmsError(err)) throw err;
      report(err, { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the database could not be reached');
    }
    if (res == null || typeof res !== 'object') {
      report(new Error('the client answered with no response object'), { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the database gave an unexpected answer');
    }
    return res;
  }

  function rowsOf(res: PostgrestResponseLike, op: AdapterOp, m: ResolvedMapping): Row[] {
    if (res.data == null) return [];
    if (Array.isArray(res.data)) return res.data as Row[];
    if (typeof res.data === 'object') return [res.data as Row];
    report(new Error('the client answered with data that is not rows'), { op, collection: m.key, returned: 'internal' });
    throw new CmsError('internal', 'the database gave an unexpected answer');
  }

  function columnsOf(m: ResolvedMapping, fields: readonly FieldDef[]): string {
    const cols = new Set<string>([m.id]);
    if (m.revision) cols.add(m.revision);
    for (const f of fields) cols.add(m.columnOf.get(f.path) as string);
    return [...cols].join(',');
  }

  function idOf(m: ResolvedMapping, row: Row, op: AdapterOp): string {
    const raw = row[m.id];
    if (typeof raw === 'string' && raw) return raw;
    if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw);
    report(new Error(`a row has no usable value in the id column "${m.id}"`), { op, collection: m.key, returned: 'internal' });
    throw new CmsError('internal', 'the database gave an unexpected answer');
  }

  function revisionOf(m: ResolvedMapping, row: Row, values: Values, op: AdapterOp): string {
    if (m.revision === null) return hash(JSON.stringify([row[m.id], values]));
    const raw = row[m.revision];
    if (typeof raw === 'string' && raw) return raw;
    if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw);
    report(new Error(`a row has no value in the revision column "${m.revision}": make it NOT NULL with a default and an update trigger`), {
      op,
      collection: m.key,
      returned: 'internal',
    });
    throw new CmsError('internal', 'the record adapter is misconfigured');
  }

  function toEntry(m: ResolvedMapping, row: Row, fields: readonly FieldDef[], op: AdapterOp): RecordEntry {
    const values: Values = {};
    for (const f of fields) values[f.path] = fromColumn(f, row[m.columnOf.get(f.path) as string]);
    return { id: idOf(m, row, op), values, revision: revisionOf(m, row, values, op) };
  }

  /** Validated values → a row patch keyed by column. */
  function toPatch(m: ResolvedMapping, values: Values): Row {
    const patch: Row = {};
    for (const [path, v] of Object.entries(values)) {
      const col = m.columnOf.get(path);
      if (!col) throw new CmsError('field_not_editable', `"${path}" is not an editable field of "${m.key}"`, { collection: m.key, path });
      patch[col] = v === undefined ? null : v;
    }
    return patch;
  }

  /** A write may not move an entry out of the caller's scope. */
  function checkScope(patch: Row, scope: Array<[string, ScopeValue]>, m: ResolvedMapping): void {
    for (const [col, v] of scope) {
      if (col in patch && patch[col] !== v) {
        throw new CmsError('forbidden', `this change would move the entry out of your part of "${m.key}"`, { reason: 'scope' });
      }
    }
  }

  function applyFilter(b: PostgrestFilterLike, m: ResolvedMapping, f: Filter): PostgrestFilterLike {
    const col = m.columnOf.get(f.field);
    if (!col) throw new CmsError('bad_request', `"${f.field}" is not a field of "${m.key}"`);
    switch (f.op) {
      case 'eq':
        return f.value === null ? b.is(col, null) : b.eq(col, f.value);
      case 'in':
        return applyIn(b, col, f.value);
      case 'gte':
        return b.gte(col, f.value);
      case 'lte':
        return b.lte(col, f.value);
      case 'range': {
        if (f.value.min !== undefined) b = b.gte(col, f.value.min);
        if (f.value.max !== undefined) b = b.lte(col, f.value.max);
        return b;
      }
      default:
        throw new CmsError('bad_request', 'unknown filter operator');
    }
  }

  /**
   * The zero-row rule. An UPDATE or DELETE that changed nothing never
   * resolves: read the row back with the same client and scope to say why.
   * Not visible (or no such id) → not_found; visible but at another revision
   * than `baseRevision` → conflict; visible and at that revision → the
   * database refused it (row-level security) → forbidden.
   */
  async function diagnose(
    client: PostgrestClientLike,
    m: ResolvedMapping,
    id: string,
    scope: Array<[string, ScopeValue]>,
    baseRevision: string | undefined,
    op: 'update' | 'remove',
  ): Promise<CmsError> {
    const b = applyScope(client.from(m.table).select(columnsOf(m, [])).eq(m.id, id), scope);
    const res = await run(b.maybeSingle(), op, m);
    if (res.error) {
      if (INVALID_INPUT.has(res.error.code ?? '')) return new CmsError('not_found', `no entry "${id}" in "${m.key}"`);
      return storeError(res.error, res.status, op, m);
    }
    const row = rowsOf(res, op, m)[0];
    if (!row) return new CmsError('not_found', `no entry "${id}" in "${m.key}"`);
    const current = revisionOf(m, row, {}, op);
    if (baseRevision !== undefined && current !== baseRevision) {
      return new CmsError('conflict', `entry "${id}" of "${m.key}" changed since it was read`, { id, expected: baseRevision, current });
    }
    return new CmsError('forbidden', `you may not ${op === 'remove' ? 'delete' : 'change'} entry "${id}" of "${m.key}"`, { id });
  }

  /* ---------------------------- record history ---------------------------- */

  /** The mapped fields among the values written. */
  function fieldsOf(m: ResolvedMapping, values: Values): FieldDef[] {
    return m.fields.filter((f) => Object.prototype.hasOwnProperty.call(values, f.path));
  }

  /** A row's values for these fields, as the protocol has them. */
  function valuesOf(m: ResolvedMapping, row: Row, fields: readonly FieldDef[]): Values {
    const out: Values = {};
    for (const f of fields) out[f.path] = fromColumn(f, row[m.columnOf.get(f.path) as string]);
    return out;
  }

  /** "Before" rows of bulk calls: ONE read per call (all its ids), each item takes its row. */
  const batches = new Map<string, { rows: Promise<Map<string, Row> | null>; left: Set<string> }>();

  async function readRows(client: PostgrestClientLike, m: ResolvedMapping, ids: string[], ctx: Ctx, op: AdapterOp): Promise<Map<string, Row> | null> {
    try {
      const scope = await scopeOf(m, ctx, op);
      const res = await run(applyIn(applyScope(client.from(m.table).select(columnsOf(m, m.fields)), scope), m.id, ids), op, m);
      if (res.error) return null;
      return new Map(rowsOf(res, op, m).map((r) => [idOf(m, r, op), r]));
    } catch {
      return null;
    }
  }

  /**
   * The stored values of a row before a write, for its history: one read with
   * the same client and scope; for an item of a bulk call, the call's single
   * `in()` read. Null when it cannot be read (the write then decides).
   */
  async function rowBefore(client: PostgrestClientLike, m: ResolvedMapping, id: string, ctx: Ctx, op: AdapterOp, fields: readonly FieldDef[]): Promise<Values | null> {
    const audit = ctx.audit;
    try {
      if (audit?.batchId && audit.batchIds?.includes(id)) {
        let entry = batches.get(audit.batchId);
        if (!entry) {
          const ids = audit.batchIds.slice(0, 100);
          entry = { rows: readRows(client, m, ids, ctx, op), left: new Set(ids) };
          batches.set(audit.batchId, entry);
          // A batch stopped half-way never empties its entry: keep only the latest few.
          while (batches.size > 20) batches.delete(batches.keys().next().value as string);
        }
        entry.left.delete(id);
        if (entry.left.size === 0) batches.delete(audit.batchId);
        const row = (await entry.rows)?.get(id);
        return row ? valuesOf(m, row, fields) : null;
      }
      const scope = await scopeOf(m, ctx, op);
      const res = await run(applyScope(client.from(m.table).select(columnsOf(m, fields)).eq(m.id, id), scope).maybeSingle(), op, m);
      if (res.error) return null;
      const row = rowsOf(res, op, m)[0];
      return row ? valuesOf(m, row, fields) : null;
    } catch (err) {
      if (isCmsError(err) && err.code === 'unauthorized') throw err;
      return null;
    }
  }

  /** The scope a history row carries, and history reads are filtered with. */
  async function historyScope(m: ResolvedMapping, ctx: Ctx, op: AdapterOp): Promise<Record<string, ScopeValue> | null> {
    const h = m.history;
    if (!h?.scope) return null;
    return scopeJson(await scopeOf(h.scope === 'collection' ? m : { ...m, scope: h.scope }, ctx, op));
  }

  /**
   * One history row after a successful write, with the same (user's own)
   * client. Never throws: a failure is reported to onError and the write's
   * result warns `history_failed` (the write is not undone).
   */
  async function writeHistory(
    client: PostgrestClientLike,
    m: ResolvedMapping,
    ctx: Ctx,
    recordId: string,
    op: RecordHistoryOp,
    stored: { changedFields: string[]; before: unknown; after: unknown },
    revision?: string,
  ): Promise<void> {
    const h = m.history;
    if (!h) return;
    try {
      const audit = auditOf(ctx);
      const { col } = h;
      const row: Row = {
        [col.collection]: m.key,
        [col.recordId]: recordId,
        [col.op]: op,
        [col.actor]: audit.actor,
        [col.actorId]: audit.actorId,
        [col.onBehalfOf]: audit.onBehalfOf ?? null,
        [col.before]: stored.before,
        [col.after]: stored.after,
      };
      if (col.actorLabel) row[col.actorLabel] = audit.actorLabel;
      if (col.batchId) row[col.batchId] = audit.batchId ?? null;
      if (col.changedFields) row[col.changedFields] = stored.changedFields;
      if (col.revision) row[col.revision] = revision ?? null;
      if (col.scope) row[col.scope] = await historyScope(m, ctx, 'historyWrite');
      // No select: an INSERT policy is enough (who may read history is a separate policy).
      const res = (await (client.from(h.table).insert(row) as unknown as PromiseLike<PostgrestResponseLike>)) as PostgrestResponseLike | null;
      if (res == null || typeof res !== 'object') throw new Error('the history insert gave no answer');
      if (res.error) throw res.error;
    } catch (err) {
      report(err, { op: 'historyWrite', collection: m.key });
      warn(ctx, 'history_failed');
    }
  }

  const textOf = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');

  /** A stored history row as the core's entry (the current `redact` applies to old rows too). */
  function toHistoryEntry(m: ResolvedMapping, row: Row): RecordHistoryEntry | null {
    const h = m.history as NonNullable<ResolvedMapping['history']>;
    const { col } = h;
    const op = textOf(row[col.op]) as RecordHistoryOp;
    if (!HISTORY_OPS.includes(op)) return null;
    const at = textOf(row[col.createdAt]);
    const time = Date.parse(at);
    const label = col.actorLabel ? textOf(row[col.actorLabel]) : '';
    const onBehalfOf = textOf(row[col.onBehalfOf]);
    const changed = col.changedFields && Array.isArray(row[col.changedFields]) ? (row[col.changedFields] as unknown[]).filter((x): x is string => typeof x === 'string') : null;
    const entry: RecordHistoryEntry = {
      id: textOf(row[col.id]),
      date: Number.isNaN(time) ? at : new Date(time).toISOString(),
      op,
      actor: {
        ...(textOf(row[col.actorId]) ? { id: textOf(row[col.actorId]) } : {}),
        ...(label ? { label, ...(label.includes('@') ? { email: label } : { name: label }) } : {}),
        ...(row[col.actor] === 'ai' ? { ai: true } : {}),
        ...(onBehalfOf ? { onBehalfOf } : {}),
      },
    };
    const revision = col.revision ? textOf(row[col.revision]) : '';
    if (revision) entry.revision = revision;
    const batchId = col.batchId ? textOf(row[col.batchId]) : '';
    if (batchId) entry.batchId = batchId;
    const media = readMediaHistory(op, changed, row[col.before], row[col.after]);
    if (media) entry.media = media;
    else {
      const hidden = new Set(h.redact);
      entry.changes = historyChanges(changed, row[col.before], row[col.after]).map((c) =>
        hidden.has(c.path) ? { path: c.path, before: null, after: null, redacted: true as const } : c,
      );
    }
    return entry;
  }

  /** The history of one record, newest first: one read, plus one for the size of bulk calls on the page. */
  async function readHistory(c: RecordCollectionDef, id: string, ctx: Ctx & { limit: number; cursor?: string }): Promise<{ entries: RecordHistoryEntry[]; next?: string }> {
    const m = mappingOf(c);
    const h = m.history;
    if (!h) throw new CmsError('unsupported', `"${c.key}" keeps no history in the ${name} adapter`);
    const { col } = h;
    const client = await clientFor(ctx, 'history', m);
    const limit = Math.max(1, Math.min(ctx.limit, h.limit));
    const scope = col.scope ? await historyScope(m, ctx, 'history') : null;
    const cols = [col.id, col.op, col.actor, col.actorId, col.actorLabel, col.onBehalfOf, col.batchId, col.changedFields, col.before, col.after, col.revision, col.createdAt].filter((x): x is string => x !== null);
    let b = client.from(h.table).select(cols.join(',')).eq(col.collection, m.key).eq(col.recordId, id);
    if (scope && col.scope) b = b.eq(col.scope, JSON.stringify(scope));
    if (ctx.cursor !== undefined) {
      const cur = decodeHistoryCursor(ctx.cursor);
      if (!cur) throw new CmsError('bad_request', 'invalid cursor: send the "next" of the previous history page');
      b = b.or(`${col.createdAt}.lt.${quoteValue(cur[0])},and(${col.createdAt}.eq.${quoteValue(cur[0])},${col.id}.lt.${quoteValue(cur[1])})`);
    }
    b = b.order(col.createdAt, { ascending: false }).order(col.id, { ascending: false }).limit(limit + 1);
    const res = await run(b, 'history', m);
    if (res.error) {
      if (INVALID_INPUT.has(res.error.code ?? '')) return { entries: [] };
      throw storeError(res.error, res.status, 'history', m);
    }
    const rows = rowsOf(res, 'history', m);
    const page = rows.slice(0, limit);
    const entries = page.map((r) => toHistoryEntry(m, r)).filter((e): e is RecordHistoryEntry => e !== null);
    const batchIds = [...new Set(entries.map((e) => e.batchId).filter((x): x is string => Boolean(x)))];
    if (batchIds.length > 0 && col.batchId) {
      // How many records each bulk call changed (the ones whose history the caller may read).
      try {
        let q = applyIn(client.from(h.table).select(`${col.recordId},${col.batchId}`).eq(col.collection, m.key), col.batchId, batchIds);
        if (scope && col.scope) q = q.eq(col.scope, JSON.stringify(scope));
        const r = await run(q.limit(5000), 'history', m);
        if (!r.error) {
          const sizes = new Map<string, Set<string>>();
          for (const x of rowsOf(r, 'history', m)) {
            const bid = textOf(x[col.batchId]);
            if (!sizes.has(bid)) sizes.set(bid, new Set());
            sizes.get(bid)?.add(textOf(x[col.recordId]));
          }
          for (const e of entries) if (e.batchId && sizes.get(e.batchId)?.size) e.batchSize = sizes.get(e.batchId)?.size as number;
        }
      } catch {
        // The size is a hint: the page stands without it.
      }
    }
    const last = page[page.length - 1];
    return {
      entries,
      ...(rows.length > limit && last ? { next: encodeHistoryCursor(textOf(last[col.createdAt]), textOf(last[col.id])) } : {}),
    };
  }


  const anyRights = [...mappings.values()].some((m) => m.rights || m.readOnly);

  const adapter: RecordAdapter = {
    name,

    async query(c, q, ctx): Promise<QueryResult> {
      const m = mappingOf(c);
      const client = await clientFor(ctx, 'query', m);
      const scope = await scopeOf(m, ctx, 'query');
      const keys: Array<SortKey & { field: string }> = q.sort.map((s) => {
        const column = m.columnOf.get(s.field);
        if (!column) throw new CmsError('bad_request', `"${s.field}" is not a field of "${m.key}"`);
        return { field: s.field, column, dir: s.dir };
      });
      // The signature names fields, not columns: a cursor shows nothing of the table.
      const signature = sortSignature(keys.map((k) => ({ column: k.field, dir: k.dir })), '#id');
      const cursor = q.cursor !== undefined ? decodeCursor(q.cursor, signature, keys.length) : null;
      const count = q.withTotal && m.count ? m.count : null;
      const fields = m.listFields; // includes every sort field (checked with the mapping)

      let b = client.from(m.table).select(columnsOf(m, fields), count ? { count } : undefined);
      b = applyScope(b, scope);
      if (q.search) {
        if (m.search.length === 0) throw new CmsError('bad_request', `"${m.key}" has no search fields`);
        b = applySearch(b, m.search, q.search);
      }
      for (const f of q.filters) b = applyFilter(b, m, f);
      if (cursor?.k) b = b.or(keysetFilter(keys, m.id, cursor.k, cursor.i as string | number));
      for (const k of keys) b = b.order(k.column, { ascending: k.dir === 'asc' });
      b = b.order(m.id, { ascending: true });
      b = cursor && !cursor.k ? b.range(cursor.n, cursor.n + q.limit) : b.limit(q.limit + 1);

      const res = await run(b, 'query', m);
      if (res.error) throw storeError(res.error, res.status, 'query', m);
      const rows = rowsOf(res, 'query', m);
      const page = rows.slice(0, q.limit);
      const out: QueryResult = { entries: page.map((r) => toEntry(m, r, fields, 'query')) };
      const before = cursor?.n ?? 0;
      if (rows.length > q.limit && page.length > 0) {
        const last = page[page.length - 1] as Row;
        out.next = encodeCursor({
          s: signature,
          n: before + page.length,
          k: keys.map((k) => scalar(last[k.column])),
          i: idOf(m, last, 'query'),
        });
      }
      if (count && typeof res.count === 'number') out.total = cursor?.k ? before + res.count : res.count;
      return out;
    },

    async get(c, id, ctx) {
      const m = mappingOf(c);
      const client = await clientFor(ctx, 'get', m);
      const scope = await scopeOf(m, ctx, 'get');
      const b = applyScope(client.from(m.table).select(columnsOf(m, m.fields)).eq(m.id, id), scope);
      const res = await run(b.maybeSingle(), 'get', m);
      if (res.error) {
        if (INVALID_INPUT.has(res.error.code ?? '')) return null; // not an id of this table (e.g. not a uuid)
        throw storeError(res.error, res.status, 'get', m);
      }
      const row = rowsOf(res, 'get', m)[0];
      return row ? toEntry(m, row, m.fields, 'get') : null;
    },

    async create(c, values, ctx) {
      const m = writable(c);
      const client = await clientFor(ctx, 'create', m);
      const scope = await scopeOf(m, ctx, 'create');
      const patch = toPatch(m, values);
      checkScope(patch, scope, m);
      let defaults: Row = {};
      if (typeof m.defaults === 'function') defaults = (await m.defaults(ctx)) ?? {};
      else if (m.defaults) defaults = { ...m.defaults };
      for (const k of Object.keys(defaults)) {
        if (!isIdentifier(k)) {
          report(new Error(`defaults() returned a key that is not a column name: ${JSON.stringify(k)}`), { op: 'create', collection: m.key, returned: 'internal' });
          throw new CmsError('internal', 'the record adapter is misconfigured');
        }
      }
      const row: Row = { ...defaults, ...patch };
      for (const [col, v] of scope) row[col] = v;
      const written = m.history ? fieldsOf(m, values) : [];
      const res = await run(client.from(m.table).insert(row).select(columnsOf(m, written)).single(), 'create', m);
      if (res.error) throw storeError(res.error, res.status, 'create', m);
      const saved = rowsOf(res, 'create', m)[0];
      if (!saved) {
        report(new Error('insert returned no row'), { op: 'create', collection: m.key, returned: 'internal' });
        throw new CmsError('internal', 'the database gave an unexpected answer');
      }
      const out = { id: idOf(m, saved, 'create'), revision: revisionOf(m, saved, {}, 'create') };
      if (m.history) await writeHistory(client, m, ctx, out.id, 'create', historyDiff('create', null, valuesOf(m, saved, written), m.history), out.revision);
      return out;
    },

    async update(c, id, values, ctx) {
      const m = writable(c);
      const client = await clientFor(ctx, 'update', m);
      const scope = await scopeOf(m, ctx, 'update');
      const patch = toPatch(m, values);
      if (Object.keys(patch).length === 0) throw new CmsError('bad_request', 'no values given');
      checkScope(patch, scope, m);
      // History: the row before (one read, or one per bulk call), the new values from the UPDATE itself.
      const written = m.history ? fieldsOf(m, values) : [];
      const before = m.history ? await rowBefore(client, m, id, ctx, 'update', written) : null;
      let b = applyScope(client.from(m.table).update(patch).eq(m.id, id), scope);
      if (ctx.baseRevision !== undefined) b = b.eq(m.revision as string, ctx.baseRevision);
      const res = await run(b.select(columnsOf(m, written)), 'update', m);
      if (res.error) {
        // A malformed id or revision cannot match a row: diagnose like zero rows.
        if (INVALID_INPUT.has(res.error.code ?? '')) {
          const why = await diagnose(client, m, id, scope, ctx.baseRevision, 'update');
          throw why.code === 'forbidden' ? storeError(res.error, res.status, 'update', m) : why;
        }
        throw storeError(res.error, res.status, 'update', m);
      }
      const rows = rowsOf(res, 'update', m);
      if (rows.length === 0) throw await diagnose(client, m, id, scope, ctx.baseRevision, 'update');
      if (rows.length > 1) {
        report(new Error(`an update by id changed ${rows.length} rows: is "${m.id}" the primary key?`), { op: 'update', collection: m.key });
      }
      const revision = revisionOf(m, rows[0] as Row, {}, 'update');
      if (ctx.baseRevision !== undefined && revision === ctx.baseRevision) {
        report(new Error(`the revision column "${m.revision}" did not change on update: add an update trigger`), { op: 'update', collection: m.key });
      }
      if (m.history) await writeHistory(client, m, ctx, id, 'update', historyDiff('update', before ?? {}, valuesOf(m, rows[0] as Row, written), m.history), revision);
      return { revision };
    },

    async remove(c, id, ctx) {
      const m = writable(c);
      const client = await clientFor(ctx, 'remove', m);
      const scope = await scopeOf(m, ctx, 'remove');
      const before = m.history ? await rowBefore(client, m, id, ctx, 'remove', m.fields) : null;
      let b = applyScope(client.from(m.table).delete().eq(m.id, id), scope);
      if (ctx.baseRevision !== undefined) b = b.eq(m.revision as string, ctx.baseRevision);
      const res = await run(b.select(m.id), 'remove', m);
      if (res.error) {
        if (INVALID_INPUT.has(res.error.code ?? '')) {
          const why = await diagnose(client, m, id, scope, ctx.baseRevision, 'remove');
          throw why.code === 'forbidden' ? storeError(res.error, res.status, 'remove', m) : why;
        }
        throw storeError(res.error, res.status, 'remove', m);
      }
      if (rowsOf(res, 'remove', m).length === 0) throw await diagnose(client, m, id, scope, ctx.baseRevision, 'remove');
      if (m.history) await writeHistory(client, m, ctx, id, 'delete', historyDiff('delete', before ?? {}, null, m.history));
    },
  };

  /** The rows a rights rule needs: the page the core already holds, else one select by id. */
  async function rightsRows(
    m: ResolvedMapping,
    ids: string[],
    entries: readonly RecordEntry[] | undefined,
    ctx: Ctx,
    client: PostgrestClientLike,
  ): Promise<RecordEntry[]> {
    const byId = new Map((entries ?? []).map((e) => [e.id, e]));
    const needed = m.rights?.fields ?? m.fields.map((f) => f.path);
    const complete = ids.every((id) => {
      const e = byId.get(id);
      return e != null && needed.every((p) => Object.prototype.hasOwnProperty.call(e.values, p));
    });
    if (complete) return ids.map((id) => byId.get(id) as RecordEntry);
    const scope = await scopeOf(m, ctx, 'permissions');
    const out: RecordEntry[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const b = applyIn(applyScope(client.from(m.table).select(columnsOf(m, m.fields)), scope), m.id, chunk);
      const res = await run(b, 'permissions', m);
      if (res.error) throw storeError(res.error, res.status, 'permissions', m);
      for (const row of rowsOf(res, 'permissions', m)) out.push(toEntry(m, row, m.fields, 'permissions'));
    }
    return out;
  }

  /** One `rpc` call with the user's own client: the probe's answer. */
  async function probe(m: ResolvedMapping, p: NonNullable<NonNullable<ResolvedMapping['rights']>['probe']>, ids: string[], ctx: Ctx, client: PostgrestClientLike): Promise<unknown> {
    if (typeof client.rpc !== 'function') {
      report(new Error('the client has no rpc(): a rights probe needs a Supabase client'), { op: 'permissions', collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the record adapter is misconfigured');
    }
    let args: unknown = { ids };
    if (p.args) {
      try {
        args = await p.args(ids, ctx);
      } catch (err) {
        if (isCmsError(err)) throw err;
        report(err, { op: 'permissions', collection: m.key, returned: 'internal' });
        throw new CmsError('internal', 'could not prepare the rights check');
      }
    }
    if (args == null || typeof args !== 'object' || Array.isArray(args)) {
      report(new Error('rights.args() must return an object of named arguments'), { op: 'permissions', collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the record adapter is misconfigured');
    }
    const res = await run(client.rpc(p.rpc, args as Record<string, unknown>), 'permissions', m);
    if (res.error) throw storeError(res.error, res.status, 'permissions', m);
    return res.data;
  }

  /** A probe's answer with no rule: the ids the user may change, or rows `{ id, update?, remove? }`. */
  function rightsFromAnswer(m: ResolvedMapping, answer: unknown, ids: string[]): Record<string, RecordRights> {
    const out: Record<string, RecordRights> = {};
    const wanted = new Set(ids);
    const list = Array.isArray(answer) ? answer : answer == null ? [] : null;
    if (!list) {
      report(new Error('the rights function must return a list of ids or of { id, update?, remove? } rows'), { op: 'permissions', collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the rights check gave an unexpected answer');
    }
    for (const item of list) {
      if (typeof item === 'string' || typeof item === 'number') {
        if (wanted.has(String(item))) out[String(item)] = { update: true, remove: true };
      } else if (item != null && typeof item === 'object') {
        const r = item as { id?: unknown; update?: unknown; remove?: unknown };
        const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : null;
        if (id && wanted.has(id)) out[id] = { update: r.update !== false, remove: r.remove !== false };
      }
    }
    for (const id of ids) out[id] ??= { update: false, remove: false };
    return out;
  }

  if ([...mappings.values()].some((m) => m.galleries.size > 0)) {
    // Photos of gallery fields: child tables + Storage, same client, same error handling.
    (adapter as { media?: RecordAdapter['media'] }).media = createSupabaseMedia({
      name,
      mappingOf,
      async visible(client, m, recordId, ctx, op) {
        const scope = await scopeOf(m, ctx, op);
        const res = await run(applyScope(client.from(m.table).select(m.id).eq(m.id, recordId), scope).maybeSingle(), op, m);
        if (res.error) {
          if (INVALID_INPUT.has(res.error.code ?? '')) return false;
          throw storeError(res.error, res.status, op, m);
        }
        return rowsOf(res, op, m).length === 1;
      },
      clientFor,
      run: (p, op, m) => run(p as { then: PostgrestFilterLike['then'] }, op, m),
      rowsOf,
      storeError,
      report,
      historyOn: (m) => m.history !== null,
      async history(client, m, field, recordId, ctx, op, change) {
        if (!m.history) return;
        await writeHistory(client, m, ctx, recordId, op, mediaHistoryDiff(op, field, change, m.history));
      },
    });
  }

  if ([...mappings.values()].some((m) => m.history)) {
    adapter.hasHistory = (c) => mappings.get(c.key)?.history != null;
    adapter.history = readHistory;
  }

  if (anyRights) {
    adapter.permissions = async (c, ids, ctx, entries) => {
      const m = mappingOf(c);
      const out: Record<string, RecordRights> = {};
      if (ids.length === 0) return out;
      if (m.readOnly) {
        for (const id of ids) out[id] = { update: false, remove: false };
        return out;
      }
      if (!m.rights) {
        // No host rule: every readable row looks editable; the database decides on save.
        for (const id of ids) out[id] = { update: true, remove: true };
        return out;
      }
      const { rule, probe: p } = m.rights;
      const client = await clientFor(ctx, 'permissions', m);
      // At most one request each, side by side: the probe, and the rows if the page does not hold them.
      const [answer, rows] = await Promise.all([
        p ? probe(m, p, ids, ctx, client) : Promise.resolve(undefined),
        rule ? rightsRows(m, ids, entries, ctx, client) : Promise.resolve([] as RecordEntry[]),
      ]);
      if (!rule) return rightsFromAnswer(m, answer, ids);
      for (const row of rows) {
        let r: RecordRights;
        try {
          r = await rule({ id: row.id, values: structuredClone(row.values) }, ctx, answer);
        } catch (err) {
          if (isCmsError(err)) throw err;
          report(err, { op: 'permissions', collection: m.key, returned: 'internal' });
          throw new CmsError('internal', 'the rights rule failed');
        }
        out[row.id] = { update: r?.update === true, remove: r?.remove === true };
      }
      return out;
    };
  }

  return adapter;
}

function scalar(v: unknown): CursorValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return String(v);
  throw new CmsError('bad_request', 'this column cannot be used to page a list');
}

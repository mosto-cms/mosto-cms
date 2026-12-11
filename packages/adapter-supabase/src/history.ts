/**
 * Record history on Supabase: one row in an append-only table after every
 * successful write, inserted with the signed-in user's OWN client (the same
 * client as the write, so the table's row-level security decides who may
 * write and read history rows). See `docs/sql/record-history.sql` for a
 * table and policies to adapt.
 *
 * Failure policy: the history row is written AFTER the write succeeded. If
 * that insert fails, the write is NOT undone and NOT reported as failed: the
 * operation's result carries `warnings: ['history_failed']` and `onError` gets
 * the raw error (op `historyWrite`). A refused write stores nothing.
 */
import type { Ctx, RecordCollectionDef } from '@mosto-cms/core';
import { HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, HISTORY_MAX_STRING_LENGTH } from '@mosto-cms/core';
import { fromBase64Url, toBase64Url } from './base64url.js';
import { isIdentifier, MappingError, type ScopeValue } from './mapping.js';

type MaybePromise<T> = T | Promise<T>;

/**
 * Column names of the history table. Defaults in brackets. `null` (only where
 * allowed) leaves that information out: the table has no such column.
 */
export type SupabaseHistoryColumns = {
  /** Primary key, filled by the database (uuid default) ["id"]. Used to page. */
  id?: string;
  /** The collection key ["collection"]. */
  collection?: string;
  /** The record id, as text ["record_id"]. */
  recordId?: string;
  /** `create`, `update`, `delete`, `media_upload`, `media_reorder`, `media_alt`, `media_remove` ["op"]. */
  op?: string;
  /** `human` or `ai` ["actor"]. */
  actor?: string;
  /** The principal id (the host's user id, or a key id) ["actor_id"]. */
  actorId?: string;
  /** E-mail (else name) at the time of the write ["actor_label"]. */
  actorLabel?: string | null;
  /** The person an AI acted for ["on_behalf_of"]. */
  onBehalfOf?: string;
  /** Shared by the rows of one bulk call ["batch_id"]. */
  batchId?: string | null;
  /** The changed field paths, text[] ["changed_fields"]. */
  changedFields?: string | null;
  /** jsonb: field path → value before ["before"]. */
  before?: string;
  /** jsonb: field path → value after ["after"]. */
  after?: string;
  /** The record's revision after the write ["revision"]. */
  revision?: string | null;
  /** jsonb: the scope of the write, e.g. `{ "account_id": "…" }` ["scope"]. */
  scope?: string | null;
  /** When, filled by the database (`default now()`) ["created_at"]. Used to page. */
  createdAt?: string;
};

/** Where and how a collection's history is stored. */
export type SupabaseHistoryOptions = {
  /** The append-only history table. */
  table: string;
  columns?: SupabaseHistoryColumns;
  /**
   * The scope every history row carries (and every history read is filtered
   * with). Default: the collection's own `scope`, so each row names the
   * tenant / account it belongs to. `false`: none.
   */
  scope?: ((ctx: Ctx) => MaybePromise<Record<string, ScopeValue>>) | false;
  /** Field paths whose values are never stored (the row only says they changed). */
  redact?: string[];
  /** Rows per history page, at most (default 50, max 100). */
  limit?: number;
  /** Strings longer than this many characters are cut and marked (default 2,000). */
  maxStringLength?: number;
};

export type ResolvedHistory = {
  table: string;
  col: {
    id: string;
    collection: string;
    recordId: string;
    op: string;
    actor: string;
    actorId: string;
    actorLabel: string | null;
    onBehalfOf: string;
    batchId: string | null;
    changedFields: string | null;
    before: string;
    after: string;
    revision: string | null;
    scope: string | null;
    createdAt: string;
  };
  /** `collection`: the collection's own scope function. */
  scope: ((ctx: Ctx) => MaybePromise<Record<string, ScopeValue>>) | 'collection' | null;
  redact: string[];
  limit: number;
  maxStringLength: number;
};

const NULLABLE = new Set(['actorLabel', 'batchId', 'changedFields', 'revision', 'scope']);
const DEFAULTS: ResolvedHistory['col'] = {
  id: 'id',
  collection: 'collection',
  recordId: 'record_id',
  op: 'op',
  actor: 'actor',
  actorId: 'actor_id',
  actorLabel: 'actor_label',
  onBehalfOf: 'on_behalf_of',
  batchId: 'batch_id',
  changedFields: 'changed_fields',
  before: 'before',
  after: 'after',
  revision: 'revision',
  scope: 'scope',
  createdAt: 'created_at',
};

/**
 * The history of one collection: the adapter-wide option, overridden per
 * collection (`false` turns it off). Checked when the adapter is created.
 */
export function resolveHistory(
  global: SupabaseHistoryOptions | undefined,
  local: Partial<SupabaseHistoryOptions> | false | undefined,
  c: RecordCollectionDef,
  where: string,
): ResolvedHistory | null {
  if (local === false) return null;
  if (global === undefined && local === undefined) return null;
  for (const [o, w] of [
    [global, 'history'],
    [local, `${where}.history`],
  ] as const) {
    if (o === undefined) continue;
    if (o == null || typeof o !== 'object' || Array.isArray(o)) throw new MappingError(`${w} must be { table, columns?, scope?, redact?, limit?, maxStringLength? } or false`);
    const known = new Set(['table', 'columns', 'scope', 'redact', 'limit', 'maxStringLength']);
    for (const k of Object.keys(o)) if (!known.has(k)) throw new MappingError(`${w}.${k} is not a history option`);
  }
  const merged: Partial<SupabaseHistoryOptions> = { ...(global ?? {}), ...(local ?? {}), columns: { ...(global?.columns ?? {}), ...(local ? local.columns : {}) } };
  const w = local ? `${where}.history` : 'history';
  if (!isIdentifier(merged.table)) throw new MappingError(`${w}.table must be a plain table name, got ${JSON.stringify(merged.table)}`);
  const col = { ...DEFAULTS };
  for (const [k, v] of Object.entries(merged.columns ?? {})) {
    if (!(k in DEFAULTS)) throw new MappingError(`${w}.columns.${k} is not a history column (${Object.keys(DEFAULTS).join(', ')})`);
    if (v === null) {
      if (!NULLABLE.has(k)) throw new MappingError(`${w}.columns.${k} cannot be null (it is required)`);
      (col as Record<string, string | null>)[k] = null;
      continue;
    }
    if (!isIdentifier(v)) throw new MappingError(`${w}.columns.${k} must be a plain column name, got ${JSON.stringify(v)}`);
    (col as Record<string, string | null>)[k] = v;
  }
  const names = Object.values(col).filter((v): v is string => v !== null);
  if (new Set(names).size !== names.length) throw new MappingError(`${w}.columns: two items map to the same column`);
  if (merged.scope !== undefined && merged.scope !== false && typeof merged.scope !== 'function') {
    throw new MappingError(`${w}.scope must be a function (ctx) => ({ column: value }), or false`);
  }
  // A collection's own `redact` must name its fields; the adapter-wide one applies where the field exists.
  for (const [o, ow] of [
    [global?.redact, 'history.redact'],
    [local ? local.redact : undefined, `${where}.history.redact`],
  ] as const) {
    if (o !== undefined && (!Array.isArray(o) || !o.every((p) => typeof p === 'string'))) throw new MappingError(`${ow} must be a list of field paths`);
  }
  for (const p of (local && local.redact) || []) if (!c.fields.some((f) => f.path === p)) throw new MappingError(`${where}.history.redact: "${p}" is not a field of "${c.key}"`);
  const redact = [...new Set([...(global?.redact ?? []), ...((local && local.redact) || [])])].filter((p) => c.fields.some((f) => f.path === p));
  const limit = merged.limit ?? HISTORY_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_MAX_LIMIT) throw new MappingError(`${w}.limit must be an integer from 1 to ${HISTORY_MAX_LIMIT}`);
  const maxStringLength = merged.maxStringLength ?? HISTORY_MAX_STRING_LENGTH;
  if (!Number.isInteger(maxStringLength) || maxStringLength < 16) throw new MappingError(`${w}.maxStringLength must be an integer of at least 16`);
  if (merged.scope !== false && merged.scope !== undefined && col.scope === null) {
    throw new MappingError(`${w}.scope is set but columns.scope is null: there is nowhere to store it`);
  }
  return {
    table: merged.table,
    col,
    scope: col.scope === null || merged.scope === false ? null : merged.scope ?? 'collection',
    redact: [...redact],
    limit,
    maxStringLength,
  };
}

/** A scope object as stable JSON (sorted keys): the value stored and filtered on. */
export function scopeJson(scope: Array<[string, ScopeValue]>): Record<string, ScopeValue> | null {
  if (scope.length === 0) return null;
  return Object.fromEntries([...scope].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The opaque cursor of a history page: the last row's time and id. */
export function encodeHistoryCursor(at: string, id: string): string {
  return `h${toBase64Url(JSON.stringify([at, id]))}`;
}

export function decodeHistoryCursor(raw: string): [string, string] | null {
  if (!raw.startsWith('h')) return null;
  const text = fromBase64Url(raw.slice(1));
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && v[0] && v[1]) return [v[0], v[1]];
  } catch {
    // fall through
  }
  return null;
}

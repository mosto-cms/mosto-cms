/**
 * Record collections (schema v2): types, the adapter contract and value checks.
 *
 * A record collection's entries live in the host app's own store (a database
 * table), reached through a `RecordAdapter`. The core owns every rule that
 * must be the same whatever the store: the fence (declared fields only),
 * value validation against the schema, roles per collection, the AI rules.
 * The adapter owns the store: queries, writes, revisions, and the store's own
 * permissions (row-level security), which stay the real gate row by row.
 *
 * Contract for adapters, in short (full text in docs/records.md):
 * - Every call runs with the caller's own identity (`ctx.principal`), never
 *   with a key that bypasses the store's permissions.
 * - A write that changes nothing because the store refused it MUST NOT
 *   resolve: answer `forbidden` (not allowed), `conflict` (the revision moved)
 *   or `not_found` (no such entry, or not visible). Zero rows changed is
 *   never a success.
 * - `revision` is opaque to the core (e.g. an `updated_at` timestamp); it MUST
 *   change on every successful update.
 */
import type { Access } from './cms.js';
import { CmsError, type CmsErrorCode } from './errors.js';
import type { RecordHistoryChange, RecordHistoryMedia, RecordHistoryOp, RecordWarning, WriteAudit } from './record-history.js';
import {
  FILTER_OPS,
  LIST_KINDS,
  MAX_PAGE_SIZE,
  recordListConfig,
  type FieldDef,
  type FilterOp,
  type RecordCollectionDef,
  type SortDir,
} from './schema.js';

/* -------------------------------- types -------------------------------- */

/** How the caller reached the CMS. */
export type PrincipalVia = 'host-session' | 'editor-session' | 'key';

/** Who is calling, as the transport established it. */
export type Principal = {
  /** Stable id of the person or key (the host's user id, the key id…). */
  id: string;
  email: string;
  name: string;
  /** The host's role names for this caller, e.g. `['editor']`. Matched against a collection's `roles`. */
  roles: string[];
  /** What the caller may do (write, collections, actor). */
  access: Access;
  via: PrincipalVia;
  /** The person an AI or a platform acts for. Required for every AI write to a record collection. */
  onBehalfOf?: string;
};

/** The context of one adapter call. */
export type Ctx = {
  principal: Principal;
  /** The incoming HTTP request, when there is one (an adapter may read the host session from it). */
  request?: Request;
  signal?: AbortSignal;
  /**
   * Set by the core on every write call (create, update, remove, photo
   * actions): who writes, for the record history. AI writes always carry
   * `onBehalfOf`; the items of one bulk call share `batchId`.
   */
  audit?: WriteAudit;
  /**
   * Report something that failed AFTER a successful write (e.g. the history
   * row could not be stored). The write stands; the core adds the code to the
   * operation's `warnings`.
   */
  warn?: (code: RecordWarning) => void;
};

/**
 * A value of a record field. `null` clears an optional field. A `gallery`
 * holds `MediaItem[]` (read-only in entry writes).
 */
export type RecordValue = string | number | boolean | string[] | MediaItem[] | null;

/** Field values of a record, keyed by field path (flat: `{ "it.title": "…", "price": 10 }`). */
export type Values = Record<string, RecordValue>;

/** A record as the protocol returns it. */
export type RecordEntry = {
  /** Opaque id (stringified by the adapter). */
  id: string;
  /** Declared fields only; a field the store has no value for is `null` or absent. */
  values: Values;
  /** Opaque revision, sent back as `baseRevision` to update or delete. */
  revision: string;
  /** Display title (added by the core from `titleField`). */
  title?: string;
  /** Per-row rights for the UI (added by the core when asked and the adapter can tell). */
  can?: RecordRights;
};

export type FilterScalar = string | number | boolean;

export type Filter =
  | { field: string; op: 'eq'; value: FilterScalar | null }
  | { field: string; op: 'in'; value: Array<string | number> }
  | { field: string; op: 'gte' | 'lte'; value: string | number }
  | { field: string; op: 'range'; value: { min?: string | number; max?: string | number } };

export type Sort = { field: string; dir: SortDir };

/**
 * A query as the adapter receives it: already checked against the collection's
 * `list` block (declared filters and sort fields only, values typed), with the
 * default sort and page size applied.
 */
export type Query = {
  /** Case-insensitive "contains" on any of the collection's `list.search` fields. */
  search?: string;
  /** All must match (AND). */
  filters: Filter[];
  /** In order; the adapter MUST add the id ascending as the last key, so pages are stable. */
  sort: Sort[];
  /** Page size, 1-200. */
  limit: number;
  /** Opaque cursor returned as `next` by the previous page. */
  cursor?: string;
  /** Ask for `total` (the count of matching entries). The adapter MAY ignore it. */
  withTotal?: boolean;
};

/** A query as a client sends it (`queryEntries`). */
export type QueryInput = Partial<Omit<Query, 'filters' | 'sort'>> & { filters?: Filter[]; sort?: Sort[] };

export type QueryResult = {
  entries: RecordEntry[];
  /** Count of matching entries, when the adapter knows it. */
  total?: number;
  /** Cursor of the next page; absent on the last page. */
  next?: string;
};

export type RecordRights = { update: boolean; remove: boolean };

/** One change of one entry, newest first in `entryHistory`. */
export type RecordHistoryEntry = {
  /** The history row's own id, when the store has one. */
  id?: string;
  /** Revision of the entry after this change, when the store knows it (photo actions do not move it). */
  revision?: string;
  /** ISO 8601. */
  date: string;
  op: RecordHistoryOp;
  actor: {
    id?: string;
    email?: string;
    name?: string;
    /** How the person was called at the time (e-mail or name). */
    label?: string;
    via?: PrincipalVia;
    /** True for an AI write; `onBehalfOf` names the person it acted for. */
    ai?: boolean;
    onBehalfOf?: string;
  };
  /** Field changes (create, update, delete): the changed fields only. */
  changes?: RecordHistoryChange[];
  /** Photo actions (`media_*`): what changed in the gallery. */
  media?: RecordHistoryMedia;
  /** Set when the change was one item of a bulk call. */
  batchId?: string;
  /** How many entries the bulk call changed (that the caller can see), when the store can tell. */
  batchSize?: number;
};

/** A page of history (`entryHistory`): newest first; `next` is the cursor of the following page. */
export type RecordHistoryPage = { entries: RecordHistoryEntry[]; next?: string };

/**
 * Storage of a record collection. Implementations: `createMemoryRecordAdapter`
 * (tests), `@mosto-cms/adapter-supabase` (Supabase, row-level security). Run
 * `runRecordAdapterContract` from `@mosto-cms/core/testing` against yours.
 */
export interface RecordAdapter {
  readonly name: string;
  /** One page of entries the caller may read. */
  query(c: RecordCollectionDef, q: Query, ctx: Ctx): Promise<QueryResult>;
  /** One entry, or null when it does not exist or the caller may not read it. */
  get(c: RecordCollectionDef, id: string, ctx: Ctx): Promise<RecordEntry | null>;
  /** Insert. `forbidden` when the store refuses. Values are already validated. */
  create(c: RecordCollectionDef, values: Values, ctx: Ctx): Promise<{ id: string; revision: string }>;
  /**
   * Partial update: only the given fields. With `baseRevision`, only if the
   * entry is still at it (`conflict` otherwise). Zero rows changed MUST throw
   * `forbidden`, `conflict` or `not_found`, never resolve.
   */
  update(c: RecordCollectionDef, id: string, values: Values, ctx: Ctx & { baseRevision?: string }): Promise<{ revision: string }>;
  /** Delete, with the same zero-row rule as `update`. */
  remove(c: RecordCollectionDef, id: string, ctx: Ctx & { baseRevision?: string }): Promise<void>;
  /**
   * Optional: what the caller may do on each entry, for the UI. The store
   * stays the real gate. Called at most once per page (when the schema opts in
   * with `rowRights`). `entries`: the same entries as the page just read (or
   * the one `get` read), so a rule on row values needs no second read. An id
   * left out of the answer gets no rights.
   */
  permissions?(c: RecordCollectionDef, ids: string[], ctx: Ctx, entries?: readonly RecordEntry[]): Promise<Record<string, RecordRights>>;
  /**
   * Optional: the changes of one entry, newest first (e.g. from an audit
   * table), at most `limit`, from `cursor` (the `next` of the previous page).
   * An adapter with history stores one row after EVERY successful write
   * (never after a refused one) with `ctx.audit`; when storing it fails, the
   * write stands and the adapter calls `ctx.warn('history_failed')`.
   */
  history?(c: RecordCollectionDef, id: string, ctx: Ctx & { limit: number; cursor?: string }): Promise<RecordHistoryEntry[] | RecordHistoryPage>;
  /** Optional, with `history`: whether this collection keeps one (default: every collection does). */
  hasHistory?(c: RecordCollectionDef): boolean;
  /** Optional: the photos of `gallery` fields. Without it, galleries are hidden from entries and media ops are `unsupported`. */
  readonly media?: MediaAdapter;
}

/**
 * One photo of a `gallery` field, as the protocol returns it (ordered by
 * `position`; position 0 is the cover).
 */
export type MediaItem = {
  /** Opaque id of the photo (its child row), unique within the gallery. */
  id: string;
  /** Public URL of the file. */
  url: string;
  /** Description for screen readers and search engines. */
  alt: string | null;
  /** 0-based place in the gallery, as the core numbers it (the store may keep gaps). */
  position: number;
};

/** A file the core has already checked (type sniffed from its bytes, size, extension). */
export type MediaFile = {
  bytes: Uint8Array;
  /** One of the gallery's accepted MIME types, matching the bytes. */
  contentType: string;
  /** Extension from the content type (`jpg`, `png`, `webp`, `avif`, `gif`), never from a file name. */
  ext: string;
  /** Same as `bytes.length`. */
  size: number;
};

/**
 * The photos of record collections (`gallery` fields): child rows plus files
 * in a storage bucket. Exposed as `RecordAdapter.media`; implementations:
 * `createMemoryRecordAdapter({ media: true })` (tests) and
 * `@mosto-cms/adapter-supabase` (a `gallery` mapping). Run
 * `runMediaAdapterContract` from `@mosto-cms/core/testing` against yours.
 *
 * The core checks before every call: the caller may write the collection, the
 * record exists and is visible (`get`), the field is a writable gallery, and
 * the file (type from its first bytes, size), the count (`maxItems`) and the
 * description (`altRequired`, `altMaxLength`). The adapter runs with the
 * caller's own identity, so the store's permissions decide row by row, and:
 * - a write the store refuses MUST throw (`forbidden`, `not_found`), never
 *   resolve as if it was saved;
 * - `upload` stores the file first, then adds the row at the end; when the row
 *   is refused it removes the file again (no orphan files);
 * - `remove` deletes the file FIRST, then the row (storage permissions often
 *   check the parent record, which a later step may change); a failure after
 *   the file is gone is reported as `partial_failure`, never as success;
 * - `reorder` gets every id of the gallery in the new order; an id that does
 *   not belong to the record, or a missing one, is `conflict` (the gallery
 *   changed since it was read). After it, positions have no duplicates.
 */
export interface MediaAdapter {
  readonly name: string;
  /** The photos of one record, ordered by position (then id). */
  list(c: RecordCollectionDef, field: FieldDef, recordId: string, ctx: Ctx): Promise<MediaItem[]>;
  /** The first photo (the cover) of each record, for list views. Records with no photo are absent. */
  covers(c: RecordCollectionDef, field: FieldDef, recordIds: string[], ctx: Ctx): Promise<Record<string, MediaItem>>;
  /** Store the file, then add its row at the end. Refused row → the stored file is removed again. */
  upload(c: RecordCollectionDef, field: FieldDef, recordId: string, file: MediaFile & { alt: string | null }, ctx: Ctx): Promise<MediaItem>;
  /** New order: `ids` is every photo of the gallery, first = cover. */
  reorder(c: RecordCollectionDef, field: FieldDef, recordId: string, ids: string[], ctx: Ctx): Promise<void>;
  /** Change a photo's description. */
  update(c: RecordCollectionDef, field: FieldDef, recordId: string, mediaId: string, patch: { alt: string | null }, ctx: Ctx): Promise<void>;
  /** Delete one photo: its file first, then its row. */
  remove(c: RecordCollectionDef, field: FieldDef, recordId: string, mediaId: string, ctx: Ctx): Promise<void>;
  /**
   * Delete every file of a record's gallery (and its rows when the store does
   * not cascade), BEFORE the record itself is deleted. Nothing removable while
   * files exist → `forbidden`.
   */
  clear(c: RecordCollectionDef, field: FieldDef, recordId: string, ctx: Ctx): Promise<{ removed: number }>;
}

/**
 * Sent to the host after every successful record write (map it to cache tags).
 * A bulk call sends ONE event with the ids that were written (never the failed ones).
 */
export type RecordWriteEvent = {
  op:
    | 'createEntry'
    | 'updateEntry'
    | 'deleteEntry'
    | 'updateEntries'
    | 'deleteEntries'
    | 'uploadRecordMedia'
    | 'reorderRecordMedia'
    | 'updateRecordMedia'
    | 'removeRecordMedia';
  collection: string;
  /** The record(s) written (for media ops: the record whose gallery changed). */
  ids: string[];
  /** Media ops: the gallery field. */
  field?: string;
  /** Media ops: the photos added, changed or removed. */
  mediaIds?: string[];
};

/** One entry named by a bulk call, with the revision the caller read (optional for people, required for AI). */
export type BulkItem = { id: string; baseRevision?: string };

/** What happened to one entry of a bulk call. */
export type BulkItemResult =
  | { id: string; ok: true; /** New revision (`updateEntries`). */ revision?: string; /** Saved, but something after it failed (e.g. `history_failed`). */ warnings?: RecordWarning[] }
  | {
      id: string;
      ok: false;
      /** `conflict`, `forbidden`, `not_found`, `validation_failed` (with `issues`), `unauthorized` or `internal`. */
      code: CmsErrorCode;
      message: string;
      issues?: ValueIssue[];
      /** A finer reason, when the store gives one (e.g. `referenced`: other entries still point to it). */
      reason?: string;
    };

/** The answer of `updateEntries` / `deleteEntries`: one result per item, in the order sent. */
export type BulkResult = {
  results: BulkItemResult[];
  succeeded: number;
  failed: number;
  /** Every warning of the written items (e.g. `history_failed`); absent when none. */
  warnings?: RecordWarning[];
  /** The id the history rows of this call share (absent when nothing was written). */
  batchId?: string;
};

/* ------------------------------ validation ------------------------------ */

/** One problem with one value: `details.issues` of a `validation_failed` error. */
export type ValueIssue = {
  path: string;
  code:
    | 'required'
    | 'type'
    | 'min'
    | 'max'
    | 'step'
    | 'integer'
    | 'option'
    | 'format'
    | 'max_length'
    | 'max_items'
    | 'single_line'
    | 'control_chars'
    | 'scheme'
    /** From the store, not the schema: the value is already used by another entry (a unique constraint). */
    | 'unique';
  message: string;
};

const DANGEROUS_SCHEME = /^\s*(javascript|vbscript|data):/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_ID_LENGTH = 256;

function isCalendarDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** True when `v` is a valid value of a `date` field (`YYYY-MM-DD`, or RFC 3339 with `time`). */
export function isDateValue(field: Pick<FieldDef, 'time'>, v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = (field.time ? DATE_TIME_RE : DATE_RE).exec(v);
  if (!m) return false;
  if (!isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  return !field.time || !Number.isNaN(Date.parse(v));
}

function stringIssue(field: FieldDef, value: string, path: string): ValueIssue | null {
  if (CONTROL_CHARS.test(value)) return { path, code: 'control_chars', message: 'contains control characters' };
  if (field.maxLength != null && [...value].length > field.maxLength) {
    return { path, code: 'max_length', message: `longer than ${field.maxLength} characters` };
  }
  const media = field.kind === 'image' || field.kind === 'video' || field.kind === 'imageList';
  if ((media || field.kind === 'url') && DANGEROUS_SCHEME.test(value)) {
    return { path, code: 'scheme', message: 'URL scheme not allowed' };
  }
  if (field.kind !== 'multiline' && /[\r\n]/.test(value)) {
    return { path, code: 'single_line', message: 'must be a single line' };
  }
  return null;
}

/**
 * Check one value against its record field. Returns the first problem, or
 * null. `null` is accepted for optional fields (it clears them).
 */
export function checkRecordValue(field: FieldDef, value: unknown): ValueIssue | null {
  const path = field.path;
  const bad = (code: ValueIssue['code'], message: string): ValueIssue => ({ path, code, message });
  if (value === null || value === undefined) {
    return field.required ? bad('required', 'is required') : null;
  }
  switch (field.kind) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return bad('type', 'expects a number');
      if (field.integer && !Number.isInteger(value)) return bad('integer', 'expects a whole number');
      if (field.min != null && value < field.min) return bad('min', `must be at least ${field.min}`);
      if (field.max != null && value > field.max) return bad('max', `must be at most ${field.max}`);
      if (field.step != null) {
        const k = (value - (field.min ?? 0)) / field.step;
        if (Math.abs(k - Math.round(k)) > 1e-9 * Math.max(1, Math.abs(k))) {
          return bad('step', `must be a multiple of ${field.step}`);
        }
      }
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : bad('type', 'expects true or false');
    case 'select':
      if (typeof value !== 'string') return bad('type', 'expects one of the options');
      return field.options?.some((o) => o.value === value) ? null : bad('option', `"${value}" is not one of the options`);
    case 'date':
      if (typeof value !== 'string') return bad('type', 'expects a date');
      return isDateValue(field, value)
        ? null
        : bad('format', field.time ? 'expects an RFC 3339 date-time' : 'expects a date as YYYY-MM-DD');
    case 'gallery':
      // Photos change through the media operations; a gallery value is never written.
      return bad('type', 'a gallery is changed with the media operations');
    case 'relation':
      if (typeof value !== 'string' || value.length === 0) return bad('type', 'expects the id of an entry');
      if (value.length > MAX_ID_LENGTH || CONTROL_CHARS.test(value) || /[\r\n]/.test(value)) {
        return bad('format', 'not a valid id');
      }
      return null;
    case 'list':
    case 'imageList': {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) return bad('type', 'expects a list of strings');
      if (field.required && value.length === 0) return bad('required', 'is required');
      if (field.maxItems != null && value.length > field.maxItems) return bad('max_items', `more than ${field.maxItems} items`);
      for (let i = 0; i < value.length; i++) {
        const issue = stringIssue(field, value[i] as string, `${path}.${i}`);
        if (issue) return issue;
      }
      return null;
    }
    default: {
      if (typeof value !== 'string') return bad('type', 'expects a string');
      if (field.required && value.trim() === '') return bad('required', 'is required');
      return stringIssue(field, value, path);
    }
  }
}

/** The declared field of a record collection at exactly `path` (no list-item paths). */
export function recordField(c: RecordCollectionDef, path: string): FieldDef | undefined {
  return c.fields.find((f) => f.path === path);
}

/**
 * The fence and the value checks for a record write, BEFORE any adapter call.
 * - an undeclared path, a `readOnly` field, or an `ai.locked` field written by
 *   AI: `field_not_editable` (the first one found);
 * - then every value is checked; all problems at once: `validation_failed`
 *   with `details.issues` (on create, every required writable field must be given).
 * Returns a clean copy of the values.
 */
export function validateRecordValues(
  c: RecordCollectionDef,
  values: unknown,
  opts: { mode: 'create' | 'update'; actor?: 'human' | 'ai' },
): Values {
  if (values == null || typeof values !== 'object' || Array.isArray(values)) {
    throw new CmsError('bad_request', 'input.values must be an object');
  }
  const out: Values = {};
  for (const path of Object.keys(values)) {
    const field = recordField(c, path);
    if (!field) {
      throw new CmsError('field_not_editable', `"${path}" is not an editable field of "${c.key}"`, { collection: c.key, path });
    }
    if (field.readOnly) {
      throw new CmsError('field_not_editable', `"${path}" of "${c.key}" is read-only`, { collection: c.key, path, reason: 'read_only' });
    }
    if (field.kind === 'gallery') {
      throw new CmsError('field_not_editable', `"${path}" of "${c.key}" is a gallery: change it with uploadRecordMedia, reorderRecordMedia, updateRecordMedia, removeRecordMedia`, {
        collection: c.key,
        path,
        reason: 'media_field',
      });
    }
    if (opts.actor === 'ai' && field.ai?.locked) {
      throw new CmsError('field_not_editable', `"${path}" of "${c.key}" is locked for AI`, { collection: c.key, path, reason: 'ai_locked' });
    }
  }
  const issues: ValueIssue[] = [];
  for (const [path, value] of Object.entries(values as Record<string, unknown>)) {
    const issue = checkRecordValue(recordField(c, path) as FieldDef, value);
    if (issue) issues.push(issue);
    else out[path] = (value === undefined ? null : structuredClone(value)) as RecordValue;
  }
  if (opts.mode === 'create') {
    for (const f of c.fields) {
      if (f.required && !f.readOnly && !(f.path in out) && !issues.some((i) => i.path === f.path)) {
        issues.push({ path: f.path, code: 'required', message: 'is required' });
      }
    }
  }
  if (issues.length > 0) {
    throw new CmsError(
      'validation_failed',
      `${issues.length} invalid value${issues.length > 1 ? 's' : ''} for "${c.key}": ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
      { collection: c.key, issues },
    );
  }
  return out;
}

/* -------------------------------- queries -------------------------------- */

const MAX_FILTERS = 20;
const MAX_IN_VALUES = 100;
const MAX_SORT_KEYS = 3;
const MAX_SEARCH_LENGTH = 200;
const MAX_CURSOR_LENGTH = 2048;

function filterScalarOk(field: FieldDef, v: unknown): boolean {
  switch (field.kind) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'select':
      return typeof v === 'string' && Boolean(field.options?.some((o) => o.value === v));
    case 'date':
      return isDateValue(field, v);
    default:
      return typeof v === 'string' && v.length <= 1000 && !CONTROL_CHARS.test(v);
  }
}

/**
 * Check a client's query against the collection's `list` block and apply the
 * defaults. Only declared filters (field + op) and sort fields are accepted;
 * values must fit the field. Throws `bad_request`.
 */
export function normalizeQuery(c: RecordCollectionDef, input: QueryInput = {}): Query {
  const list = recordListConfig(c);
  const bad = (msg: string, details?: Record<string, unknown>) => new CmsError('bad_request', msg, details);
  const q: Query = { filters: [], sort: [], limit: list.pageSize };

  if (input.search !== undefined) {
    if (typeof input.search !== 'string') throw bad('input.search must be a string');
    const s = input.search.trim();
    if (s.length > MAX_SEARCH_LENGTH) throw bad(`input.search is longer than ${MAX_SEARCH_LENGTH} characters`);
    if (CONTROL_CHARS.test(s)) throw bad('input.search contains control characters');
    if (s) {
      if (list.search.length === 0) throw bad(`"${c.key}" has no search fields`);
      q.search = s;
    }
  }

  if (input.filters !== undefined) {
    if (!Array.isArray(input.filters)) throw bad('input.filters must be an array');
    if (input.filters.length > MAX_FILTERS) throw bad(`at most ${MAX_FILTERS} filters`);
    input.filters.forEach((raw, i) => {
      const where = `input.filters[${i}]`;
      if (raw == null || typeof raw !== 'object') throw bad(`${where} must be { field, op, value }`);
      const { field: path, op, value } = raw as { field?: unknown; op?: unknown; value?: unknown };
      if (typeof path !== 'string' || !FILTER_OPS.includes(op as FilterOp)) throw bad(`${where} must be { field, op, value }`);
      if (!list.filters.some((f) => f.field === path && f.op === op)) {
        throw bad(`${where}: "${path}" ${String(op)} is not an allowed filter of "${c.key}"`, {
          allowed: list.filters.map((f) => ({ field: f.field, op: f.op })),
        });
      }
      const field = recordField(c, path) as FieldDef;
      const scalarOk = (v: unknown) => filterScalarOk(field, v);
      switch (op as FilterOp) {
        case 'eq':
          if (value !== null && !scalarOk(value)) throw bad(`${where}: value does not fit the ${field.kind} field`);
          q.filters.push({ field: path, op: 'eq', value: value as FilterScalar | null });
          break;
        case 'in':
          if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IN_VALUES || !value.every(scalarOk)) {
            throw bad(`${where}: value must be a list of 1-${MAX_IN_VALUES} values of the ${field.kind} field`);
          }
          q.filters.push({ field: path, op: 'in', value: [...value] as Array<string | number> });
          break;
        case 'gte':
        case 'lte':
          if (!scalarOk(value)) throw bad(`${where}: value does not fit the ${field.kind} field`);
          q.filters.push({ field: path, op: op as 'gte' | 'lte', value: value as string | number });
          break;
        case 'range': {
          const r = value as { min?: unknown; max?: unknown } | null;
          if (r == null || typeof r !== 'object' || Array.isArray(r) || (r.min === undefined && r.max === undefined)) {
            throw bad(`${where}: value must be { min?, max? } with at least one bound`);
          }
          const out: { min?: string | number; max?: string | number } = {};
          for (const k of ['min', 'max'] as const) {
            if (r[k] === undefined) continue;
            if (!scalarOk(r[k])) throw bad(`${where}: ${k} does not fit the ${field.kind} field`);
            out[k] = r[k] as string | number;
          }
          q.filters.push({ field: path, op: 'range', value: out });
          break;
        }
      }
    });
  }

  if (input.sort !== undefined) {
    if (!Array.isArray(input.sort)) throw bad('input.sort must be an array');
    if (input.sort.length > MAX_SORT_KEYS) throw bad(`at most ${MAX_SORT_KEYS} sort keys`);
    input.sort.forEach((raw, i) => {
      const s = raw as { field?: unknown; dir?: unknown } | null;
      if (s == null || typeof s.field !== 'string' || (s.dir !== 'asc' && s.dir !== 'desc')) {
        throw bad(`input.sort[${i}] must be { field, dir: "asc" | "desc" }`);
      }
      if (!list.sort.fields.includes(s.field)) {
        throw bad(`input.sort[${i}]: "${s.field}" is not a sort field of "${c.key}"`, { allowed: list.sort.fields });
      }
      q.sort.push({ field: s.field, dir: s.dir });
    });
  }
  if (q.sort.length === 0 && list.sort.default) q.sort.push({ ...list.sort.default });

  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || (input.limit as number) < 1) throw bad('input.limit must be a positive integer');
    q.limit = Math.min(input.limit as number, MAX_PAGE_SIZE);
  }
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== 'string' || input.cursor.length === 0 || input.cursor.length > MAX_CURSOR_LENGTH) {
      throw bad('input.cursor must be the "next" of a previous page');
    }
    q.cursor = input.cursor;
  }
  if (input.withTotal !== undefined) {
    if (typeof input.withTotal !== 'boolean') throw bad('input.withTotal must be a boolean');
    if (input.withTotal) q.withTotal = true;
  }
  return q;
}

/** Keep only declared fields of an adapter's answer (the fence also applies to reads). */
export function fenceValues(c: RecordCollectionDef, values: unknown): Values {
  const out: Values = {};
  if (values == null || typeof values !== 'object') return out;
  for (const f of c.fields) {
    // Gallery values come from the media adapter only (the core adds them).
    if (f.kind === 'gallery') continue;
    if (Object.prototype.hasOwnProperty.call(values, f.path)) {
      const v = (values as Record<string, unknown>)[f.path];
      out[f.path] = (v === undefined ? null : v) as RecordValue;
    }
  }
  return out;
}

/** The display title of a record: `titleField` (with `{locale}`), then the first text field, then the id. */
export function recordTitle(c: RecordCollectionDef, entry: Pick<RecordEntry, 'id' | 'values'>, locale: string): string {
  const candidates: unknown[] = [];
  if (c.titleField) candidates.push(entry.values[c.titleField.replace(/\{locale\}/g, locale)]);
  const firstText = c.fields.find((f) => f.kind === 'text' && !LIST_KINDS.has(f.kind));
  if (firstText) candidates.push(entry.values[firstText.path]);
  const t = candidates.find((v) => typeof v === 'string' && v.trim());
  return typeof t === 'string' ? t : entry.id;
}

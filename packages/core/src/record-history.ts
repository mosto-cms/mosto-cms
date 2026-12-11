/**
 * Record history: what an adapter stores after every successful record write
 * (who, when, which fields, before and after), and how it is read back.
 *
 * The rules are the same for every store, so they live here and every adapter
 * uses them:
 * - only the fields that changed are stored, with their value before and after;
 * - a field in `redact` is named as changed but its values are never stored
 *   (`{ "$redacted": true }`);
 * - a very long string is cut to `maxStringLength` characters (default 2,000)
 *   and marked (`{ "$truncated": true, "value": …, "length": … }`), so an
 *   audit row stays small; a cut value can be read but never restored;
 * - photos (`gallery` fields) are summarised: photo ids, the description, the
 *   order. File bytes are never stored.
 *
 * The core passes who is writing on every write call (`ctx.audit`): an AI write
 * always carries `onBehalfOf`, and the items of one bulk call share a `batchId`.
 */
import { jsonEqual } from './paths.js';
import type { Ctx, PrincipalVia, RecordValue, Values } from './records.js';

/** What a history entry records. */
export const HISTORY_OPS = ['create', 'update', 'delete', 'media_upload', 'media_reorder', 'media_alt', 'media_remove'] as const;
export type RecordHistoryOp = (typeof HISTORY_OPS)[number];

/** Strings longer than this (in characters) are cut in the history. */
export const HISTORY_MAX_STRING_LENGTH = 2000;
/** Lists keep at most this many items in the history. */
export const HISTORY_MAX_LIST_ITEMS = 200;
/** `entryHistory` page size: default and maximum. */
export const HISTORY_DEFAULT_LIMIT = 50;
export const HISTORY_MAX_LIMIT = 100;

/**
 * Something that went wrong AFTER the write succeeded. The write stands (it is
 * never undone); the operation's result lists the warning.
 * - `history_failed`: the write was saved but its history row could not be.
 */
export type RecordWarning = 'history_failed';

/** Who makes a write, as the core passes it to the adapter on every write call (`ctx.audit`). */
export type WriteAudit = {
  actor: 'human' | 'ai';
  /** The principal's id (the host's user id, or a key id). */
  actorId: string;
  /** How the person was called at the time of the write: e-mail, else name, else id. */
  actorLabel: string;
  via: PrincipalVia;
  /** The person an AI acts for. Always set for AI writes (the core refuses them otherwise). */
  onBehalfOf?: string;
  /** Shared by every item of one bulk call (`updateEntries`, `deleteEntries`). */
  batchId?: string;
  /** Bulk calls: every id of the batch, so an adapter can read all "before" rows at once. */
  batchIds?: string[];
};

/** The audit of a write: `ctx.audit`, or (an adapter called directly) derived from the principal. */
export function auditOf(ctx: Ctx): WriteAudit {
  if (ctx.audit) return ctx.audit;
  const p = ctx.principal;
  const ai = p.access?.actor === 'ai';
  return {
    actor: ai ? 'ai' : 'human',
    actorId: p.id,
    actorLabel: p.email || p.name || p.id,
    via: p.via,
    ...(p.onBehalfOf ? { onBehalfOf: p.onBehalfOf } : {}),
  };
}

/** Report a warning to the core (a no-op when the adapter is called directly). */
export function warn(ctx: Ctx, code: RecordWarning): void {
  try {
    ctx.warn?.(code);
  } catch {
    // A warning never changes the answer.
  }
}

/* ------------------------------ stored values ------------------------------ */

export type TruncatedValue = { $truncated: true; value: string | string[]; length: number };
export type RedactedValue = { $redacted: true };
/** A field's value as a history row stores it. */
export type StoredHistoryValue = RecordValue | TruncatedValue | RedactedValue;

export type HistoryValueOptions = {
  /** Field paths whose values are never stored. */
  redact?: readonly string[];
  /** Cut strings longer than this (characters). Default 2,000. */
  maxStringLength?: number;
};

function cut(s: string, max: number): string | null {
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max).join('') : null;
}

/** A value ready to be stored: cut when too long (and marked), as is otherwise. */
export function storedHistoryValue(value: RecordValue | undefined, opts: HistoryValueOptions = {}): StoredHistoryValue {
  const max = opts.maxStringLength ?? HISTORY_MAX_STRING_LENGTH;
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const short = cut(value, max);
    return short === null ? value : { $truncated: true, value: short, length: [...value].length };
  }
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === 'string')) return null; // photos are summarised elsewhere
    const list = value as string[];
    let changed = list.length > HISTORY_MAX_LIST_ITEMS;
    const out = list.slice(0, HISTORY_MAX_LIST_ITEMS).map((v) => {
      const short = cut(v, max);
      if (short === null) return v;
      changed = true;
      return short;
    });
    return changed ? { $truncated: true, value: out, length: list.length } : [...list];
  }
  return value;
}

/** True for a stored marker object (`$truncated` / `$redacted`). */
function isMarker(v: unknown): v is TruncatedValue | RedactedValue {
  return v != null && typeof v === 'object' && !Array.isArray(v) && ('$truncated' in v || '$redacted' in v);
}

/** A stored value read back: the value, and whether it was cut or hidden. */
export function readStoredHistoryValue(v: unknown): { value: RecordValue | null; truncated?: true; redacted?: true } {
  if (v === undefined || v === null) return { value: null };
  if (isMarker(v)) {
    if ('$redacted' in v) return { value: null, redacted: true };
    const t = v as TruncatedValue;
    const value = typeof t.value === 'string' || (Array.isArray(t.value) && t.value.every((x) => typeof x === 'string')) ? t.value : null;
    return { value, truncated: true };
  }
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return { value: v };
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return { value: v as string[] };
  return { value: null };
}

/* --------------------------------- diffs --------------------------------- */

/** What one history row stores: the changed field paths and their values before and after. */
export type HistoryDiff = {
  changedFields: string[];
  /** Null for a create. */
  before: Record<string, StoredHistoryValue> | null;
  /** Null for a delete. */
  after: Record<string, StoredHistoryValue> | null;
};

/**
 * The diff of one write.
 * - create: `before` null, every given field;
 * - update: only the fields whose value changed (`before` = the stored row
 *   read before the write, `after` = the values written);
 * - delete: `after` null, every field of the snapshot.
 */
export function historyDiff(op: 'create' | 'update' | 'delete', before: Values | null, after: Values | null, opts: HistoryValueOptions = {}): HistoryDiff {
  const redact = new Set(opts.redact ?? []);
  const paths =
    op === 'create' ? Object.keys(after ?? {}) : op === 'delete' ? Object.keys(before ?? {}) : Object.keys(after ?? {}).filter((p) => !jsonEqual((before ?? {})[p] ?? null, (after ?? {})[p] ?? null));
  const side = (values: Values | null): Record<string, StoredHistoryValue> | null => {
    if (values === null) return null;
    const out: Record<string, StoredHistoryValue> = {};
    for (const p of paths) out[p] = redact.has(p) ? { $redacted: true } : storedHistoryValue(values[p], opts);
    return out;
  };
  return {
    changedFields: paths,
    before: op === 'create' ? null : side(before ?? {}),
    after: op === 'delete' ? null : side(after ?? {}),
  };
}

/** One changed field of a history entry. */
export type RecordHistoryChange = {
  path: string;
  before: RecordValue | null;
  after: RecordValue | null;
  /** A value was cut (too long): shown, never restored. */
  truncated?: true;
  /** The values are not stored (`redact`): only the fact that it changed. */
  redacted?: true;
};

/** The changes of a stored row (`changed_fields`, `before`, `after`). */
export function historyChanges(changedFields: readonly string[] | null | undefined, before: unknown, after: unknown): RecordHistoryChange[] {
  const b = before != null && typeof before === 'object' && !Array.isArray(before) ? (before as Record<string, unknown>) : {};
  const a = after != null && typeof after === 'object' && !Array.isArray(after) ? (after as Record<string, unknown>) : {};
  const paths = Array.isArray(changedFields) && changedFields.length > 0 ? changedFields : [...new Set([...Object.keys(b), ...Object.keys(a)])];
  return paths
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((path) => {
      const rb = readStoredHistoryValue(b[path]);
      const ra = readStoredHistoryValue(a[path]);
      return {
        path,
        before: rb.value,
        after: ra.value,
        ...(rb.truncated || ra.truncated ? { truncated: true as const } : {}),
        ...(rb.redacted || ra.redacted ? { redacted: true as const } : {}),
      };
    });
}

/* --------------------------------- photos --------------------------------- */

/** A gallery's state as a history row stores it (never file bytes or paths). */
export type MediaHistorySide = { ids?: string[]; alt?: string | null; order?: string[] };

/** What a photo action changed, in a history entry. */
export type RecordHistoryMedia = {
  field: string;
  /** The photos added, described, removed, or (reorder) the new order. */
  ids: string[];
  /** Upload, description, remove: the description before and after. */
  alt?: { before: string | null; after: string | null };
  /** Reorder: the photo ids before and after. */
  order?: { before: string[]; after: string[] };
};

/** The stored row of a photo action: `changed_fields` = the gallery, `before`/`after` keyed by it. */
export function mediaHistoryDiff(op: 'media_upload' | 'media_reorder' | 'media_alt' | 'media_remove', field: string, change: { ids: string[]; altBefore?: string | null; altAfter?: string | null; orderBefore?: string[]; orderAfter?: string[] }, opts: HistoryValueOptions = {}): { changedFields: string[]; before: Record<string, MediaHistorySide> | null; after: Record<string, MediaHistorySide> | null } {
  const alt = (v: string | null | undefined) => {
    const s = storedHistoryValue(v ?? null, opts);
    return typeof s === 'string' ? s : s && typeof s === 'object' && '$truncated' in s ? (s.value as string) : null;
  };
  const ids = change.ids.slice(0, HISTORY_MAX_LIST_ITEMS);
  switch (op) {
    case 'media_upload':
      return { changedFields: [field], before: null, after: { [field]: { ids, alt: alt(change.altAfter) } } };
    case 'media_remove':
      return { changedFields: [field], before: { [field]: { ids, alt: alt(change.altBefore) } }, after: null };
    case 'media_alt':
      return { changedFields: [field], before: { [field]: { ids, alt: alt(change.altBefore) } }, after: { [field]: { ids, alt: alt(change.altAfter) } } };
    case 'media_reorder':
      return {
        changedFields: [field],
        before: { [field]: { order: (change.orderBefore ?? []).slice(0, HISTORY_MAX_LIST_ITEMS) } },
        after: { [field]: { order: (change.orderAfter ?? ids).slice(0, HISTORY_MAX_LIST_ITEMS) } },
      };
  }
}

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const altOf = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A stored photo action read back. Null when the row does not describe one. */
export function readMediaHistory(op: RecordHistoryOp, changedFields: readonly string[] | null | undefined, before: unknown, after: unknown): RecordHistoryMedia | null {
  if (!op.startsWith('media_')) return null;
  const side = (v: unknown, f: string): Record<string, unknown> | null => {
    const o = v != null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>)[f] : null;
    return o != null && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  };
  const field =
    (Array.isArray(changedFields) ? changedFields.find((f) => typeof f === 'string') : undefined) ??
    Object.keys((after ?? before ?? {}) as Record<string, unknown>)[0];
  if (!field) return null;
  const b = side(before, field);
  const a = side(after, field);
  if (op === 'media_reorder') {
    const order = { before: strList(b?.order), after: strList(a?.order) };
    return { field, ids: order.after, order };
  }
  const ids = strList((a ?? b)?.ids);
  return { field, ids, alt: { before: op === 'media_upload' ? null : altOf(b?.alt), after: op === 'media_remove' ? null : altOf(a?.alt) } };
}

/**
 * Building PostgREST filters safely, and the keyset cursor.
 *
 * Column names come only from the checked mapping (plain identifiers). User
 * input (search text, filter values, cursor values) only ever lands in a
 * value position, and is quoted or passed through a builder method that
 * sends it verbatim:
 *
 * - `eq`, `gte`, `lte`, `ilike` on one column: `column=op.<value>`. PostgREST
 *   takes such a value as written, so commas, parentheses and quotes are
 *   harmless there.
 * - Inside a logic tree (`or=(…)`) and an `in.(…)` list, values are always
 *   wrapped in double quotes, with `\` and `"` escaped by a backslash: the
 *   PostgREST syntax for reserved characters.
 * - Search text is a LIKE pattern: `\`, `%` and `_` are escaped with a
 *   backslash (the Postgres default LIKE escape). PostgREST turns `*` into `%`
 *   in LIKE patterns and has no escape for it, so a `*` the user typed becomes
 *   `_` (any one character): the match is a little wider, never narrower.
 */
import { CmsError } from '@mosto-cms/core';
import { fromBase64Url, toBase64Url } from './base64url.js';
import type { PostgrestFilterLike } from './client.js';

/** A value in a PostgREST logic tree or `in` list. */
export function quoteValue(value: string | number | boolean): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The ILIKE pattern of a "contains" search for `text`. */
export function containsPattern(text: string): string {
  const escaped = text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, '_');
  return `%${escaped}%`;
}

/** `column=in.("a","b")`, every value quoted. */
export function applyIn(b: PostgrestFilterLike, column: string, values: ReadonlyArray<string | number>): PostgrestFilterLike {
  return b.filter(column, 'in', `(${values.map((v) => quoteValue(v)).join(',')})`);
}

/** Case-insensitive "contains" on any of `columns`. */
export function applySearch(b: PostgrestFilterLike, columns: readonly string[], text: string): PostgrestFilterLike {
  const pattern = containsPattern(text);
  if (columns.length === 1) return b.ilike(columns[0] as string, pattern);
  return b.or(columns.map((c) => `${c}.ilike.${quoteValue(pattern)}`).join(','));
}

/* ------------------------------- the cursor ------------------------------- */

/** A raw value of a sort column, as PostgREST returned it. */
export type CursorValue = string | number | boolean | null;

export type SortKey = { column: string; dir: 'asc' | 'desc' };

/**
 * Keyset (`k` + `i`): the sort values and id of the last row of the page;
 * the next page starts strictly after it. Offset (no `k`): used only when a
 * keyset cursor would be too long (very long sort values). `n` counts the rows
 * before the next page in both forms (it makes `total` cheap with a cursor).
 */
export type Cursor = { s: string; n: number; k?: CursorValue[]; i?: string | number };

const MAX_CURSOR = 2000;

/** The sort a cursor belongs to: a cursor is refused under another sort. */
export function sortSignature(keys: readonly SortKey[], id: string): string {
  return [...keys.map((k) => `${k.column}:${k.dir}`), `${id}:asc`].join(',');
}

export function encodeCursor(c: Cursor): string {
  const keyset = `c${toBase64Url(JSON.stringify({ v: 1, ...c }))}`;
  if (keyset.length <= MAX_CURSOR || c.k === undefined) return keyset;
  return `c${toBase64Url(JSON.stringify({ v: 1, s: c.s, n: c.n }))}`;
}

function badCursor(): CmsError {
  return new CmsError('bad_request', 'invalid cursor: send the "next" of the previous page with the same sort');
}

const isScalar = (v: unknown): v is CursorValue =>
  v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

export function decodeCursor(raw: string, signature: string, keyCount: number): Cursor {
  if (!raw.startsWith('c')) throw badCursor();
  const text = fromBase64Url(raw.slice(1));
  if (text === null) throw badCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badCursor();
  }
  const c = parsed as { v?: unknown; s?: unknown; n?: unknown; k?: unknown; i?: unknown };
  if (c == null || typeof c !== 'object' || c.v !== 1 || c.s !== signature) throw badCursor();
  if (!Number.isSafeInteger(c.n) || (c.n as number) < 0) throw badCursor();
  const out: Cursor = { s: signature, n: c.n as number };
  if (c.k !== undefined) {
    if (!Array.isArray(c.k) || c.k.length !== keyCount || !c.k.every(isScalar)) throw badCursor();
    if (!((typeof c.i === 'string' && c.i.length > 0) || (typeof c.i === 'number' && Number.isFinite(c.i)))) throw badCursor();
    out.k = c.k as CursorValue[];
    out.i = c.i as string | number;
  }
  return out;
}

function eqTerm(column: string, v: CursorValue): string {
  return v === null ? `${column}.is.null` : `${column}.eq.${quoteValue(v)}`;
}

/**
 * Rows strictly after `v` on one key, with Postgres' default null order
 * (ascending: nulls last; descending: nulls first). Empty: nothing is after.
 */
function afterTerms(key: SortKey, v: CursorValue): string[] {
  if (key.dir === 'asc') return v === null ? [] : [`${key.column}.gt.${quoteValue(v)}`, `${key.column}.is.null`];
  return v === null ? [`${key.column}.not.is.null`] : [`${key.column}.lt.${quoteValue(v)}`];
}

/**
 * The logic tree (for `or()`) of "after the cursor row" on the sort keys then
 * the id: (k1 after) OR (k1 = and k2 after) OR … OR (all equal and id after).
 */
export function keysetFilter(keys: readonly SortKey[], id: string, values: readonly CursorValue[], lastId: string | number): string {
  const terms: string[] = [];
  const prefix: string[] = [];
  keys.forEach((key, i) => {
    const v = values[i] ?? null;
    for (const t of afterTerms(key, v)) terms.push(prefix.length ? `and(${[...prefix, t].join(',')})` : t);
    prefix.push(eqTerm(key.column, v));
  });
  const last = `${id}.gt.${quoteValue(lastId)}`;
  terms.push(prefix.length ? `and(${[...prefix, last].join(',')})` : last);
  return terms.join(',');
}

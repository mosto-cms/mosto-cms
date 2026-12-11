/**
 * An in-memory fake of a Supabase client, for tests. It is NOT PostgREST and
 * NOT Postgres: it mimics the parts of their behaviour the adapter relies on,
 * so adapter logic can be tested with no network.
 *
 * What it mimics:
 * - The builder methods of supabase-js (`from`, `select`, `insert`, `update`,
 *   `delete`, `eq`, `is`, `in`, `gt(e)`, `lt(e)`, `ilike`, `like`, `or`,
 *   `filter`, `order`, `range`, `limit`, `single`, `maybeSingle`), turned into
 *   the same query-string parameters supabase-js sends, then PARSED with the
 *   PostgREST grammar: `column=op.value` taken verbatim; logic trees
 *   `or=(a.eq.1,and(b.gt."x,y",c.is.null))` and `in.(…)` lists with
 *   double-quoted values and backslash escapes; `*` as `%` in LIKE patterns.
 * - Filter values cast to the column type like Postgres (`22P02` on a bad
 *   number, boolean or uuid; `22007` on a bad date).
 * - Row-level security per table: rows a SELECT may not see are invisible;
 *   an UPDATE or DELETE on rows the policy refuses changes ZERO rows and
 *   returns NO error; an INSERT (or an UPDATE's new row) the policy refuses is
 *   error `42501`. A table with `rls` and no policy for a command denies it.
 *   `service_role` bypasses row-level security.
 * - `NOT NULL` (`23502`), unique columns (`23505`), an `updated_at`-style
 *   column touched by a "trigger" on every insert and update (`touch`).
 * - Responses `{ data, error, count, status }`; `single()` / `maybeSingle()`
 *   with `PGRST116`; `count: 'exact'`.
 *
 * Differences that matter: text is compared by code point (not by a
 * collation); no joins, embeds, views, transactions across requests, or
 * column types beyond the list below.
 */

export type FakeColumnType = 'text' | 'uuid' | 'int' | 'numeric' | 'bool' | 'date' | 'timestamptz' | 'text[]' | 'jsonb';
export type FakeColumn = { type: FakeColumnType; notNull?: boolean; unique?: boolean; default?: () => unknown };
export type FakeRow = Record<string, unknown>;
/** The JWT claims of the caller (`role`, `sub`, anything else your policies read). */
export type FakeAuth = { role: 'anon' | 'authenticated' | 'service_role'; sub?: string; [claim: string]: unknown };
/** A row-level security policy. `db` reads other tables (e.g. the parent row of a photo). */
export type FakePolicy = (row: FakeRow, auth: FakeAuth, db: FakeDb) => boolean;
/** Read access to every table and bucket, for policies. */
export type FakeDb = { rows(table: string): FakeRow[]; objects(bucket: string): string[] };
/** A storage policy on an object path (like `storage.objects` policies on `name`). */
export type FakeStoragePolicy = (path: string, auth: FakeAuth, db: FakeDb) => boolean;
/**
 * A Storage bucket. Policies as on `storage.objects`: an upload the insert
 * policy refuses is an error (`statusCode` "403", row-level security); a
 * remove skips what the delete policy refuses (and what select hides) and
 * lists only what it deleted, with NO error; list shows what select allows.
 */
export type FakeBucketDef = {
  public?: boolean;
  policies?: { select?: FakeStoragePolicy; insert?: FakeStoragePolicy; delete?: FakeStoragePolicy };
  /** Max file size in bytes (`413`). */
  maxBytes?: number;
  /** Allowed content types (`415`). */
  mimeTypes?: string[];
  /** Initial objects: path → content type. */
  objects?: Record<string, string>;
};
export type FakeStorageError = { name: string; message: string; status: number; statusCode: string };
/** Row-level security. A missing policy denies (as in Postgres). */
export type FakePolicies = { select?: FakePolicy; insert?: FakePolicy; update?: FakePolicy; updateCheck?: FakePolicy; delete?: FakePolicy };
export type FakeTableDef = {
  columns: Record<string, FakeColumn>;
  /** Default "id". */
  primaryKey?: string;
  /** Column set to the fake clock on every insert and update (an `updated_at` trigger). */
  touch?: string;
  rls?: FakePolicies;
  rows?: FakeRow[];
};
export type FakeError = { message: string; code: string; details: string | null; hint: string | null };
export type FakeResponse = { data: unknown; error: FakeError | null; count: number | null; status: number; statusText: string };
export type FakeRequest = { table: string; method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; params: Array<[string, string]>; body?: FakeRow };
/**
 * A database function callable with `rpc(name, args)` (PostgREST `POST /rpc/<name>`),
 * run as the caller: it sees the caller's claims and every row (like `security definer`).
 */
export type FakeFunction = (args: Record<string, unknown>, auth: FakeAuth, db: FakeDb) => unknown;

class Fail extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details: string | null = null,
  ) {
    super(message);
  }
}

/* ------------------------------ value casting ------------------------------ */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TS = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?$/;

function canonicalTs(s: string): string | null {
  const m = TS.exec(s.trim());
  if (!m) return null;
  const tz = m[6] ?? 'Z';
  const base = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${tz === 'Z' ? 'Z' : tz.length === 5 ? `${tz.slice(0, 3)}:${tz.slice(3)}` : tz}`);
  if (Number.isNaN(base)) return null;
  const iso = new Date(base).toISOString().slice(0, 19);
  return `${iso}.${(m[5] ?? '').padEnd(6, '0')}+00:00`;
}

/** A filter value (always text in the query string) as the column type. */
function castText(type: FakeColumnType, s: string): unknown {
  const bad = (code = '22P02') => new Fail(code, `invalid input syntax for type ${type}: "${s}"`);
  switch (type) {
    case 'text':
      return s;
    case 'uuid':
      if (!UUID.test(s)) throw bad();
      return s.toLowerCase();
    case 'int':
      if (!/^-?\d+$/.test(s.trim())) throw bad();
      return Number(s);
    case 'numeric':
      if (!/^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s.trim())) throw bad();
      return Number(s);
    case 'bool': {
      const v = s.trim().toLowerCase();
      if (['t', 'true', 'yes', 'on', '1'].includes(v)) return true;
      if (['f', 'false', 'no', 'off', '0'].includes(v)) return false;
      throw bad();
    }
    case 'date': {
      const m = DATE.exec(s.trim());
      if (!m) throw bad('22007');
      const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
      if (d.getUTCMonth() !== +m[2]! - 1) throw bad('22008');
      return s.trim();
    }
    case 'timestamptz': {
      const c = canonicalTs(s);
      if (!c) throw bad('22007');
      return c;
    }
    case 'text[]':
      throw new Fail('42883', 'operator does not exist for text[] in this fake');
    case 'jsonb':
      try {
        return JSON.parse(s);
      } catch {
        throw bad();
      }
  }
}

/** JSON with sorted keys: jsonb compares by value, not by key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v != null && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A JSON body value as the column type (what `json_populate_record` would accept). */
function castJson(type: FakeColumnType, v: unknown, column: string): unknown {
  if (v === null || v === undefined) return null;
  const bad = () => new Fail('22P02', `invalid input syntax for type ${type}: ${JSON.stringify(v)} (column ${column})`);
  switch (type) {
    case 'text':
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      throw bad();
    case 'int':
    case 'numeric': {
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (type === 'int' && !Number.isInteger(v)) throw bad();
        return v;
      }
      if (typeof v === 'string') return castText(type, v);
      throw bad();
    }
    case 'bool':
      if (typeof v === 'boolean') return v;
      if (typeof v === 'string') return castText(type, v);
      throw bad();
    case 'text[]':
      if (Array.isArray(v) && v.every((x) => typeof x === 'string' || x === null)) return [...v];
      throw bad();
    case 'jsonb':
      return structuredClone(v);
    default:
      if (typeof v !== 'string') throw bad();
      return castText(type, v);
  }
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if ((a != null && typeof a === 'object') || (b != null && typeof b === 'object')) {
    const x = canonical(a);
    const y = canonical(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function likeRegex(pattern: string, insensitive: boolean): RegExp {
  let re = '';
  const p = pattern.replace(/\*/g, '%');
  for (let i = 0; i < p.length; i++) {
    const ch = p[i] as string;
    if (ch === '\\' && i + 1 < p.length) re += (p[++i] as string).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else if (ch === '%') re += '[\\s\\S]*';
    else if (ch === '_') re += '[\\s\\S]';
    else re += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, insensitive ? 'i' : '');
}

/* ------------------------------ the grammar ------------------------------ */

type Pred = (row: FakeRow) => boolean;

/** A double-quoted value at `s[i]`: returns the value and the index after the closing quote. */
function readQuoted(s: string, i: number): [string, number] {
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const ch = s[j] as string;
    if (ch === '\\') {
      if (j + 1 >= s.length) break;
      out += s[++j];
    } else if (ch === '"') return [out, j + 1];
    else out += ch;
  }
  throw new Fail('PGRST100', 'unterminated quoted value');
}

/** The items of an `in` list `(a,"b,c",d)` starting at `s[i] === '('`. */
function readList(s: string, i: number): [string[], number] {
  if (s[i] !== '(') throw new Fail('PGRST100', 'expected ( for an in list');
  const items: string[] = [];
  let j = i + 1;
  if (s[j] === ')') return [items, j + 1];
  for (;;) {
    let v: string;
    if (s[j] === '"') [v, j] = readQuoted(s, j);
    else {
      const start = j;
      while (j < s.length && s[j] !== ',' && s[j] !== ')') j++;
      v = s.slice(start, j);
    }
    items.push(v);
    if (s[j] === ',') j++;
    else if (s[j] === ')') return [items, j + 1];
    else throw new Fail('PGRST100', 'bad in list');
  }
}

class Parser {
  constructor(
    private readonly table: string,
    private readonly def: FakeTableDef,
  ) {}

  column(name: string): FakeColumn {
    const c = this.def.columns[name];
    if (!c) throw new Fail('42703', `column ${this.table}.${name} does not exist`);
    return c;
  }

  /** `op.value` (optionally `not.op.value`) on `column`, value already isolated. */
  leaf(column: string, op: string, value: string | string[], negate: boolean): Pred {
    const col = this.column(column);
    let p: Pred;
    switch (op) {
      case 'is': {
        const v = String(value).toLowerCase();
        if (v === 'null') p = (r) => r[column] === null || r[column] === undefined;
        else if (v === 'true' || v === 'false') p = (r) => r[column] === (v === 'true');
        else throw new Fail('PGRST100', `bad is value ${String(value)}`);
        break;
      }
      case 'in': {
        const vals = (value as string[]).map((v) => castText(col.type, v));
        p = (r) => r[column] != null && vals.some((v) => compare(r[column], v) === 0);
        break;
      }
      case 'like':
      case 'ilike': {
        if (col.type !== 'text') throw new Fail('42883', `operator does not exist: ${col.type} ~~* unknown`);
        const re = likeRegex(String(value), op === 'ilike');
        p = (r) => typeof r[column] === 'string' && re.test(r[column] as string);
        break;
      }
      case 'eq':
      case 'neq':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const v = castText(col.type, String(value));
        const test = { eq: (d: number) => d === 0, neq: (d: number) => d !== 0, gt: (d: number) => d > 0, gte: (d: number) => d >= 0, lt: (d: number) => d < 0, lte: (d: number) => d <= 0 }[op];
        p = (r) => r[column] != null && test(compare(r[column], v));
        break;
      }
      default:
        throw new Fail('PGRST100', `unknown operator ${op}`);
    }
    // SQL: NOT of a comparison with NULL is still not true.
    return negate ? (r) => (op === 'is' ? !p(r) : r[column] != null && !p(r)) : p;
  }

  /** A simple filter `column=op.value`: the value is taken verbatim (lists excepted). */
  simple(column: string, expr: string): Pred {
    let negate = false;
    let rest = expr;
    if (rest.startsWith('not.')) {
      negate = true;
      rest = rest.slice(4);
    }
    const dot = rest.indexOf('.');
    if (dot < 0) throw new Fail('PGRST100', `bad filter ${column}=${expr}`);
    const op = rest.slice(0, dot);
    const raw = rest.slice(dot + 1);
    if (op === 'in') {
      const [items, end] = readList(raw, 0);
      if (end !== raw.length) throw new Fail('PGRST100', 'trailing characters after an in list');
      return this.leaf(column, op, items, negate);
    }
    return this.leaf(column, op, raw, negate);
  }

  /** A logic tree body (inside the outer parentheses), joined with `and` or `or`. */
  tree(s: string, joiner: 'and' | 'or'): Pred {
    const preds: Pred[] = [];
    let i = 0;
    const readItem = (): void => {
      let negate = false;
      if (s.startsWith('not.', i)) {
        negate = true;
        i += 4;
      }
      const group = /^(and|or)\(/.exec(s.slice(i));
      if (group) {
        i += group[1]!.length;
        let depth = 0;
        let j = i;
        let inQuote = false;
        for (; j < s.length; j++) {
          const ch = s[j];
          if (inQuote) {
            if (ch === '\\') j++;
            else if (ch === '"') inQuote = false;
          } else if (ch === '"') inQuote = true;
          else if (ch === '(') depth++;
          else if (ch === ')' && --depth === 0) break;
        }
        if (depth !== 0) throw new Fail('PGRST100', 'unbalanced parentheses in a logic tree');
        const inner = this.tree(s.slice(i + 1, j), group[1] as 'and' | 'or');
        preds.push(negate ? (r) => !inner(r) : inner);
        i = j + 1;
        return;
      }
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\.(not\.)?([a-z]+)\./.exec(s.slice(i));
      if (!m) throw new Fail('PGRST100', `bad logic tree item at "${s.slice(i, i + 20)}"`);
      i += m[0].length;
      const op = m[3] as string;
      let value: string | string[];
      if (op === 'in') [value, i] = readList(s, i);
      else if (s[i] === '"') {
        [value, i] = readQuoted(s, i);
        if (i < s.length && s[i] !== ',' && s[i] !== ')') throw new Fail('PGRST100', 'characters after a quoted value');
      } else {
        const start = i;
        while (i < s.length && s[i] !== ',' && s[i] !== ')') i++;
        value = s.slice(start, i);
      }
      const leaf = this.leaf(m[1] as string, op, value, Boolean(m[2]));
      preds.push(negate ? (r) => !leaf(r) : leaf);
    };
    for (;;) {
      readItem();
      if (i >= s.length) break;
      if (s[i] !== ',') throw new Fail('PGRST100', `expected , in a logic tree at "${s.slice(i, i + 20)}"`);
      i++;
    }
    return joiner === 'and' ? (r) => preds.every((p) => p(r)) : (r) => preds.some((p) => p(r));
  }
}

/* -------------------------------- the store -------------------------------- */

export type FakeSupabase = {
  /** A client signed in as `auth` (the host's "user's own client"). */
  client(auth: FakeAuth, opts?: { key?: string; headers?: Record<string, string> }): FakeClient;
  /** Paths of a bucket's objects (every object, whatever the policies), sorted. */
  objects(bucket: string): string[];
  /** The next Storage call (upload, remove, list) fails with this error. */
  failNextStorage(error: Partial<FakeStorageError> & { message: string }): void;
  /** The next table request whose method is `method` fails (e.g. the INSERT of a photo row). */
  failNextWrite(method: 'POST' | 'PATCH' | 'DELETE', error: Partial<FakeError> & { code: string }, status?: number, skip?: number): void;
  /** A copy of the rows of a table (every row, whatever the policies). */
  rows(table: string): FakeRow[];
  /** Every request, in order, as PostgREST would receive it. */
  readonly requests: FakeRequest[];
  /** The next request fails with this PostgREST error. */
  failNext(error: Partial<FakeError> & { code: string }, status?: number): void;
  /** The next request throws (a network failure). */
  throwNext(error: unknown): void;
};

export type FakeClient = {
  readonly supabaseKey: string;
  readonly headers: Record<string, string>;
  from(table: string): FakeQuery;
  rpc(fn: string, args?: Record<string, unknown>): { then: Then };
  readonly storage: { from(bucket: string): FakeBucket };
};

type StorageAnswer = Promise<{ data: unknown; error: FakeStorageError | null }>;
export type FakeBucket = {
  upload(path: string, body: Uint8Array | ArrayBuffer | string, options?: { contentType?: string; upsert?: boolean; cacheControl?: string }): StorageAnswer;
  remove(paths: string[]): StorageAnswer;
  list(path?: string, options?: { limit?: number; offset?: number }): StorageAnswer;
  getPublicUrl(path: string): { data: { publicUrl: string } };
};

export type FakeQuery = {
  select(columns?: string, options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }): FakeFilter;
  insert(values: FakeRow | FakeRow[]): FakeFilter;
  update(values: FakeRow): FakeFilter;
  delete(): FakeFilter;
};

type Then = (onfulfilled?: (value: FakeResponse) => unknown, onrejected?: (reason: unknown) => unknown) => Promise<unknown>;

export type FakeFilter = {
  then: Then;
  eq(column: string, value: unknown): FakeFilter;
  neq(column: string, value: unknown): FakeFilter;
  is(column: string, value: null | boolean): FakeFilter;
  in(column: string, values: readonly unknown[]): FakeFilter;
  gt(column: string, value: unknown): FakeFilter;
  gte(column: string, value: unknown): FakeFilter;
  lt(column: string, value: unknown): FakeFilter;
  lte(column: string, value: unknown): FakeFilter;
  like(column: string, pattern: string): FakeFilter;
  ilike(column: string, pattern: string): FakeFilter;
  or(filters: string): FakeFilter;
  filter(column: string, operator: string, value: unknown): FakeFilter;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): FakeFilter;
  range(from: number, to: number): FakeFilter;
  limit(count: number): FakeFilter;
  select(columns?: string): FakeFilter;
  single(): { then: Then };
  maybeSingle(): { then: Then };
};

export function createFakeSupabase(options: { tables: Record<string, FakeTableDef>; functions?: Record<string, FakeFunction>; buckets?: Record<string, FakeBucketDef>; start?: string }): FakeSupabase {
  const tables = new Map<string, { def: FakeTableDef; rows: FakeRow[] }>();
  const buckets = new Map<string, { def: FakeBucketDef; objects: Map<string, { contentType: string; size: number }> }>();
  for (const [name, def] of Object.entries(options.buckets ?? {})) {
    buckets.set(name, { def, objects: new Map(Object.entries(def.objects ?? {}).map(([p, t]) => [p, { contentType: t, size: 1 }])) });
  }
  const db: FakeDb = {
    rows: (table) => structuredClone(tables.get(table)?.rows ?? []),
    objects: (bucket) => [...(buckets.get(bucket)?.objects.keys() ?? [])].sort(),
  };
  let nextStorageFailure: FakeStorageError | null = null;
  let nextWriteFailure: { method: string; error: FakeError; status: number; skip: number } | null = null;
  let clock = Date.parse(options.start ?? '2026-01-01T00:00:00Z') * 1000; // microseconds
  let serial = 0;
  const requests: FakeRequest[] = [];
  let nextFailure: { error: FakeError; status: number } | null = null;
  let nextThrow: { error: unknown } | null = null;

  const now = () => {
    clock += 1;
    const ms = Math.floor(clock / 1000);
    return `${new Date(ms).toISOString().slice(0, 19)}.${String(clock % 1_000_000).padStart(6, '0')}+00:00`;
  };

  const pkOf = (def: FakeTableDef) => def.primaryKey ?? 'id';

  function newRow(table: string, def: FakeTableDef, body: FakeRow): FakeRow {
    const row: FakeRow = {};
    for (const k of Object.keys(body)) {
      if (!def.columns[k]) throw new Fail('PGRST204', `Could not find the '${k}' column of '${table}' in the schema cache`);
    }
    for (const [name, col] of Object.entries(def.columns)) {
      let v = name in body ? castJson(col.type, body[name], name) : col.default ? col.default() : null;
      if (v === null && name === pkOf(def) && !(name in body)) v = col.type === 'uuid' ? fakeUuid(++serial) : col.type === 'int' ? ++serial : `${table}-${++serial}`;
      row[name] = v;
    }
    if (def.touch) row[def.touch] = now();
    return row;
  }

  function checkConstraints(table: string, def: FakeTableDef, rows: FakeRow[], changed: FakeRow[]): void {
    for (const row of changed) {
      for (const [name, col] of Object.entries(def.columns)) {
        if ((col.notNull || name === pkOf(def)) && (row[name] === null || row[name] === undefined)) {
          throw new Fail('23502', `null value in column "${name}" of relation "${table}" violates not-null constraint`);
        }
        if (col.unique || name === pkOf(def)) {
          const clash = rows.find((r) => r !== row && !changed.includes(r) && r[name] != null && compare(r[name], row[name]) === 0);
          const clash2 = changed.find((r) => r !== row && r[name] != null && compare(r[name], row[name]) === 0);
          if (clash || clash2) {
            throw new Fail('23505', `duplicate key value violates unique constraint "${table}_${name}_key"`, 409, `Key (${name})=(${String(row[name])}) already exists.`);
          }
        }
      }
    }
  }

  /** The failure queued with failNext/throwNext, if any (consumed). */
  function takeFailure(): FakeResponse | null {
    if (nextThrow) {
      const t = nextThrow;
      nextThrow = null;
      throw t.error;
    }
    if (nextFailure) {
      const f = nextFailure;
      nextFailure = null;
      return { data: null, error: f.error, count: null, status: f.status, statusText: 'Error' };
    }
    return null;
  }

  function execute(auth: FakeAuth, req: FakeRequest, opts: { select: string | null; count: string | null; head: boolean; mode: 'many' | 'single' | 'maybe' }): FakeResponse {
    requests.push(structuredClone(req));
    const failure = takeFailure();
    if (failure) return failure;
    if (nextWriteFailure && nextWriteFailure.method === req.method && nextWriteFailure.skip-- <= 0) {
      const f = nextWriteFailure;
      nextWriteFailure = null;
      return { data: null, error: f.error, count: null, status: f.status, statusText: 'Error' };
    }
    const t = tables.get(req.table);
    if (!t) throw new Fail('PGRST205', `Could not find the table 'public.${req.table}' in the schema cache`, 404);
    const { def } = t;
    const parser = new Parser(req.table, def);
    const preds: Pred[] = [];
    let order: Array<{ column: string; asc: boolean; nullsFirst: boolean }> = [];
    let offset = 0;
    let limit: number | null = null;
    for (const [key, value] of req.params) {
      if (key === 'order') {
        order = value.split(',').map((part) => {
          const [column, dir = 'asc', nulls] = part.split('.');
          parser.column(column as string);
          const asc = dir !== 'desc';
          return { column: column as string, asc, nullsFirst: nulls ? nulls === 'nullsfirst' : !asc };
        });
      } else if (key === 'offset') offset = Number(value);
      else if (key === 'limit') limit = Number(value);
      else if (key === 'or' || key === 'and') {
        if (!value.startsWith('(') || !value.endsWith(')')) throw new Fail('PGRST100', `bad ${key} tree`);
        preds.push(parser.tree(value.slice(1, -1), key));
      } else preds.push(parser.simple(key, value));
    }
    const rls = auth.role !== 'service_role' && def.rls ? def.rls : null;
    const can = (policy: keyof FakePolicies, row: FakeRow) => !rls || Boolean(rls[policy]?.(structuredClone(row), auth, db));
    const visible = (row: FakeRow) => can('select', row);
    const matches = (row: FakeRow) => preds.every((p) => p(row));
    const project = (row: FakeRow): FakeRow => {
      if (!opts.select || opts.select.trim() === '*') return structuredClone(row);
      const out: FakeRow = {};
      for (const name of opts.select.split(',').map((s) => s.trim()).filter(Boolean)) {
        parser.column(name);
        out[name] = structuredClone(row[name] ?? null);
      }
      return out;
    };

    let result: FakeRow[];
    let count: number | null = null;
    let status = 200;

    if (req.method === 'GET') {
      let rows = t.rows.filter((r) => visible(r) && matches(r));
      count = rows.length;
      rows = [...rows].sort((a, b) => {
        for (const o of order) {
          const x = a[o.column];
          const y = b[o.column];
          if (x == null && y == null) continue;
          if (x == null) return o.nullsFirst ? -1 : 1;
          if (y == null) return o.nullsFirst ? 1 : -1;
          const d = compare(x, y);
          if (d !== 0) return o.asc ? d : -d;
        }
        return 0;
      });
      rows = rows.slice(offset, limit === null ? undefined : offset + limit);
      result = rows.map(project);
    } else if (req.method === 'POST') {
      const row = newRow(req.table, def, req.body ?? {});
      if (!can('insert', row)) throw new Fail('42501', `new row violates row-level security policy for table "${req.table}"`, 403);
      checkConstraints(req.table, def, t.rows, [row]);
      if (opts.select !== null && !visible(row)) throw new Fail('42501', `new row violates row-level security policy for table "${req.table}"`, 403);
      t.rows.push(row);
      status = 201;
      result = opts.select !== null ? [project(row)] : [];
    } else if (req.method === 'PATCH') {
      const body = req.body ?? {};
      for (const k of Object.keys(body)) {
        if (!def.columns[k]) throw new Fail('PGRST204', `Could not find the '${k}' column of '${req.table}' in the schema cache`);
      }
      const targets = t.rows.filter((r) => matches(r) && visible(r) && can('update', r));
      const updated = targets.map((r) => {
        const next: FakeRow = { ...r };
        for (const [k, v] of Object.entries(body)) next[k] = castJson((def.columns[k] as FakeColumn).type, v, k);
        if (def.touch) next[def.touch] = now();
        return next;
      });
      for (const n of updated) {
        if (rls && !(rls.updateCheck ?? rls.update)?.(structuredClone(n), auth, db)) {
          throw new Fail('42501', `new row violates row-level security policy for table "${req.table}"`, 403);
        }
        if (opts.select !== null && !visible(n)) throw new Fail('42501', `new row violates row-level security policy for table "${req.table}"`, 403);
      }
      const others = t.rows.filter((r) => !targets.includes(r));
      checkConstraints(req.table, def, [...others, ...updated], updated);
      t.rows = t.rows.map((r) => {
        const i = targets.indexOf(r);
        return i >= 0 ? (updated[i] as FakeRow) : r;
      });
      result = opts.select !== null ? updated.map(project) : [];
      status = opts.select !== null ? 200 : 204;
    } else {
      const targets = t.rows.filter((r) => matches(r) && visible(r) && can('delete', r));
      t.rows = t.rows.filter((r) => !targets.includes(r));
      result = opts.select !== null ? targets.map(project) : [];
      status = opts.select !== null ? 200 : 204;
    }

    if (opts.mode === 'single' || opts.mode === 'maybe') {
      if (result.length > 1 || (opts.mode === 'single' && result.length === 0)) {
        return {
          data: null,
          error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${result.length} rows`, hint: null },
          count: null,
          status: 406,
          statusText: 'Not Acceptable',
        };
      }
      return { data: result[0] ?? null, error: null, count: opts.count ? count : null, status, statusText: 'OK' };
    }
    const noBody = opts.head || (req.method !== 'GET' && opts.select === null);
    return { data: noBody ? null : result, error: null, count: opts.count ? count : null, status, statusText: 'OK' };
  }

  function builder(auth: FakeAuth, req: FakeRequest, initialSelect: string | null, count: string | null, head: boolean): FakeFilter {
    let select = initialSelect;
    let mode: 'many' | 'single' | 'maybe' = 'many';
    const add = (k: string, v: string) => {
      req.params.push([k, v]);
      return api;
    };
    const set = (k: string, v: string) => {
      req.params = req.params.filter(([key]) => key !== k);
      req.params.push([k, v]);
    };
    const run = (): Promise<FakeResponse> =>
      Promise.resolve().then(() => {
        try {
          return execute(auth, req, { select, count, head, mode });
        } catch (err) {
          if (!(err instanceof Fail)) throw err;
          return { data: null, error: { code: err.code, message: err.message, details: err.details, hint: null }, count: null, status: err.status, statusText: 'Error' };
        }
      });
    const then: Then = (onfulfilled, onrejected) => run().then(onfulfilled, onrejected);
    // supabase-js quotes `in` values that contain , ( or ) and nothing else.
    const listValue = (v: unknown) => (typeof v === 'string' && /[,()]/.test(v) ? `"${v}"` : `${String(v)}`);
    const api: FakeFilter = {
      then,
      eq: (c, v) => add(c, `eq.${String(v)}`),
      neq: (c, v) => add(c, `neq.${String(v)}`),
      is: (c, v) => add(c, `is.${String(v)}`),
      in: (c, values) => add(c, `in.(${[...new Set(values)].map(listValue).join(',')})`),
      gt: (c, v) => add(c, `gt.${String(v)}`),
      gte: (c, v) => add(c, `gte.${String(v)}`),
      lt: (c, v) => add(c, `lt.${String(v)}`),
      lte: (c, v) => add(c, `lte.${String(v)}`),
      like: (c, p) => add(c, `like.${p}`),
      ilike: (c, p) => add(c, `ilike.${p}`),
      or: (f) => add('or', `(${f})`),
      filter: (c, op, v) => add(c, `${op}.${String(v)}`),
      order: (c, o = {}) => {
        const existing = req.params.find(([k]) => k === 'order')?.[1];
        const nulls = o.nullsFirst === undefined ? '' : o.nullsFirst ? '.nullsfirst' : '.nullslast';
        set('order', `${existing ? `${existing},` : ''}${c}.${o.ascending === false ? 'desc' : 'asc'}${nulls}`);
        return api;
      },
      range: (from, to) => {
        set('offset', String(from));
        set('limit', String(to - from + 1));
        return api;
      },
      limit: (n) => {
        set('limit', String(n));
        return api;
      },
      select: (columns = '*') => {
        select = columns;
        return api;
      },
      single: () => {
        mode = 'single';
        return { then };
      },
      maybeSingle: () => {
        mode = 'maybe';
        return { then };
      },
    };
    return api;
  }

  for (const [name, def] of Object.entries(options.tables)) {
    const t = { def, rows: [] as FakeRow[] };
    tables.set(name, t);
    for (const r of def.rows ?? []) t.rows.push(newRow(name, def, r));
  }

  const storageFail = (status: number, statusCode: string, message: string): { data: null; error: FakeStorageError } => ({
    data: null,
    error: { name: 'StorageApiError', message, status, statusCode },
  });

  function bucketApi(auth: FakeAuth, name: string): FakeBucket {
    const get = () => buckets.get(name);
    const may = (policy: 'select' | 'insert' | 'delete', path: string) => {
      const b = get();
      if (!b || auth.role === 'service_role') return Boolean(b);
      return Boolean(b.def.policies?.[policy]?.(path, auth, db));
    };
    const takeStorageFailure = () => {
      if (!nextStorageFailure) return null;
      const f = nextStorageFailure;
      nextStorageFailure = null;
      return { data: null, error: f };
    };
    return {
      async upload(path, body, o = {}) {
        requests.push({ table: `storage:${name}`, method: 'POST', params: [['path', path]] });
        const failed = takeStorageFailure();
        if (failed) return failed;
        const b = get();
        if (!b) return storageFail(400, '404', 'Bucket not found');
        const size = typeof body === 'string' ? body.length : body.byteLength;
        const type = o.contentType ?? 'application/octet-stream';
        if (b.def.maxBytes !== undefined && size > b.def.maxBytes) return storageFail(400, '413', 'The object exceeded the maximum allowed size');
        if (b.def.mimeTypes && !b.def.mimeTypes.includes(type)) return storageFail(400, '415', `mime type ${type} is not supported`);
        if (!may('insert', path)) return storageFail(400, '403', 'new row violates row-level security policy');
        if (b.objects.has(path) && !o.upsert) return storageFail(400, '409', 'The resource already exists');
        b.objects.set(path, { contentType: type, size });
        return { data: { path, id: `obj-${++serial}`, fullPath: `${name}/${path}` }, error: null };
      },
      async remove(paths) {
        requests.push({ table: `storage:${name}`, method: 'DELETE', params: paths.map((p) => ['path', p]) });
        const failed = takeStorageFailure();
        if (failed) return failed;
        const b = get();
        if (!b) return storageFail(400, '404', 'Bucket not found');
        const deleted: Array<{ name: string; bucket_id: string }> = [];
        for (const p of paths) {
          // Like storage.objects: a delete sees only rows select allows, and removes only what delete allows.
          if (b.objects.has(p) && may('select', p) && may('delete', p)) {
            b.objects.delete(p);
            deleted.push({ name: p, bucket_id: name });
          }
        }
        return { data: deleted, error: null };
      },
      async list(path = '', o = {}) {
        requests.push({ table: `storage:${name}`, method: 'GET', params: [['prefix', path]] });
        const failed = takeStorageFailure();
        if (failed) return failed;
        const b = get();
        if (!b) return storageFail(400, '404', 'Bucket not found');
        const prefix = path ? `${path.replace(/\/$/, '')}/` : '';
        const names = new Map<string, boolean>();
        for (const p of [...b.objects.keys()].sort()) {
          if (!p.startsWith(prefix) || !may('select', p)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf('/');
          names.set(slash >= 0 ? rest.slice(0, slash) : rest, slash < 0);
        }
        const all = [...names.entries()].map(([n, isFile]) => ({ name: n, id: isFile ? `obj-${n}` : null }));
        const offset = o.offset ?? 0;
        return { data: all.slice(offset, offset + (o.limit ?? 100)), error: null };
      },
      getPublicUrl(path) {
        return { data: { publicUrl: `https://fake.supabase.test/storage/v1/object/public/${name}/${path}` } };
      },
    };
  }

  return {
    requests,
    objects: (bucket) => db.objects(bucket),
    failNextStorage(error) {
      nextStorageFailure = { name: error.name ?? 'StorageApiError', message: error.message, status: error.status ?? 400, statusCode: error.statusCode ?? '500' };
    },
    failNextWrite(method, error, status = 400, skip = 0) {
      nextWriteFailure = { method, error: { message: error.message ?? 'failure', code: error.code, details: error.details ?? null, hint: error.hint ?? null }, status, skip };
    },
    client(auth, opts = {}) {
      return {
        supabaseKey: opts.key ?? 'fake-anon-key',
        headers: { ...(opts.headers ?? {}) },
        storage: { from: (bucket: string) => bucketApi(auth, bucket) },
        from(table) {
          const req = (method: FakeRequest['method'], body?: FakeRow): FakeRequest => ({ table, method, params: [], ...(body ? { body: structuredClone(body) } : {}) });
          return {
            select: (columns = '*', o = {}) => builder(auth, req('GET'), columns, o.count ?? null, Boolean(o.head)),
            insert: (values) => {
              if (Array.isArray(values)) throw new Error('the fake inserts one row at a time');
              return builder(auth, req('POST', values), null, null, false);
            },
            update: (values) => builder(auth, req('PATCH', values), null, null, false),
            delete: () => builder(auth, req('DELETE'), null, null, false),
          };
        },
        rpc(fn, args = {}) {
          const run = (): Promise<FakeResponse> =>
            Promise.resolve().then(() => {
              requests.push({ table: `rpc/${fn}`, method: 'POST', params: [], body: structuredClone(args) });
              const failure = takeFailure();
              if (failure) return failure;
              const f = options.functions?.[fn];
              if (!f) {
                return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn} in the schema cache`, details: null, hint: null }, count: null, status: 404, statusText: 'Not Found' };
              }
              const data = f(structuredClone(args), auth, db);
              return { data: data === undefined ? null : structuredClone(data), error: null, count: null, status: 200, statusText: 'OK' };
            });
          return { then: (onfulfilled, onrejected) => run().then(onfulfilled, onrejected) };
        },
      };
    },
    rows(table) {
      return structuredClone(tables.get(table)?.rows ?? []);
    },
    failNext(error, status = 400) {
      nextFailure = { error: { message: error.message ?? 'failure', code: error.code, details: error.details ?? null, hint: error.hint ?? null }, status };
    },
    throwNext(error) {
      nextThrow = { error };
    },
  };
}

function fakeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `ffffffff-0000-4000-8000-${hex.slice(-12)}`;
}

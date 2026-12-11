/**
 * Where each record collection lives: the host's mapping (table, columns,
 * scope…), checked against the schema when the adapter is created.
 *
 * The mapping is host code, never schema JSON: the schema says what is
 * editable and how it looks, the mapping says where it is stored.
 */
import {
  getCollection,
  isRecordCollection,
  recordListConfig,
  type Ctx,
  type FieldDef,
  type MostoCmsSchema,
  type RecordCollectionDef,
  type RecordRights,
  type StatusValue,
  type Values,
} from '@mosto-cms/core';

type MaybePromise<T> = T | Promise<T>;

/** A value a scope column is filtered with and inserted with. */
export type ScopeValue = string | number | boolean;

/** Relation target with no mapping of its own: read-only, for pickers and labels. */
export type RelationMapping = {
  /** Table of the target rows. */
  table: string;
  /** Id column. Default "id". */
  id?: string;
  /** Column shown as the target's title (mapped to its `titleField`, or its first text field). */
  label: string;
  /** Like a collection's `scope`: every read of the target is filtered with it. */
  scope?: (ctx: Ctx) => MaybePromise<Record<string, ScopeValue>>;
};

/** A row of the page, as the rights rule sees it: id and field values (keyed by field path). */
export type RightsRow = { id: string; values: Values };

/** Rights of one row from its values (and, with a probe, the probe's answer). */
export type RightsRule = (row: RightsRow, ctx: Ctx) => MaybePromise<RecordRights>;

/**
 * Rights from the database and/or a rule, at most one request each per page:
 * - `rpc` alone: ask the database ONCE per page, through PostgREST `rpc` with
 *   the user's own client (a function the HOST defines): it gets the page's
 *   ids (`args`, default `{ ids }`) and returns the ids the user may change
 *   (`setof id`, an array) or rows `{ id, update?, remove? }` (missing flags
 *   count as true);
 * - `rpc` + `rule`: the answer (any JSON, e.g. the caller's own profile id)
 *   is passed to `rule` with each row of the page;
 * - `rule` alone: the same as a plain rule function, with `fields`.
 * `fields`: the field paths the rule reads (default: every field). When the
 * page already holds them (the mapping's `select`), the rows are not read again.
 */
export type RightsProbe = {
  rpc?: string;
  args?: (ids: string[], ctx: Ctx) => MaybePromise<Record<string, unknown>>;
  rule?: (row: RightsRow, answer: unknown, ctx: Ctx) => MaybePromise<RecordRights>;
  fields?: string[];
};

/** How one record collection maps onto a table. Every name is a plain column name. */
export type SupabaseCollectionMapping = {
  /** Table (or auto-updatable view). */
  table: string;
  /** Primary key column. Default "id". Ids are strings in the protocol (numbers are stringified). */
  id?: string;
  /**
   * Column holding the row's revision, sent back as `baseRevision`. It MUST
   * change on every update: an `updated_at` kept by a trigger (see the docs).
   * Default "updated_at".
   */
  revision?: string;
  /**
   * Columns every read and write is filtered with, and every insert gets
   * (e.g. `{ account_id }` of the caller's team). Called once per adapter call.
   * Throw a `CmsError` to refuse the caller. A write may not change a scope column.
   */
  scope?: (ctx: Ctx) => MaybePromise<Record<string, ScopeValue>>;
  /** Field path → column. Default: the path itself, which must then be a plain column name. */
  columns?: Record<string, string>;
  /** Columns the search box matches (ILIKE, any of them). Default: the columns of `list.search`. Text columns only. */
  search?: string[];
  /** Relation fields whose target collection has no mapping of its own. */
  relations?: Record<string, RelationMapping>;
  /** Column values of a new row, under the editor's values; scope columns win over both. */
  defaults?: Record<string, unknown> | ((ctx: Ctx) => MaybePromise<Record<string, unknown>>);
  /**
   * Optional check that the schema's `status` block lands on `column` (and,
   * when given, with these stored values). A mismatch fails at creation.
   */
  status?: { column: string; published?: StatusValue; draft?: StatusValue };
  /**
   * Field paths `query` reads (default: every field), e.g. to leave a long
   * description out of lists. Sort fields are always read. `get` reads every field.
   */
  select?: string[];
  /**
   * How `withTotal` counts: `exact` (default; a full count, fine for
   * thousands of rows), `planned` or `estimated` (Postgres estimates), or
   * `false` (never count: large tables).
   */
  count?: 'exact' | 'planned' | 'estimated' | false;
  /**
   * Per-row rights for the editor UI (read-only rows), asked once per page
   * when the schema opts in (`rowRights: true`). A rule on the row's values
   * (no extra request when the page already holds them) or a database probe
   * (`{ rpc, args?, rule? }`, one request per page). Without it every readable
   * row is shown as editable. A UI hint only: row-level security still
   * decides every write. See the README, "Row rights".
   */
  rights?: RightsRule | RightsProbe;
};

/** A mapping checked against the schema, with every default applied. */
export type ResolvedMapping = {
  key: string;
  table: string;
  id: string;
  /** Null for a derived relation target: the revision is a hash of the row. */
  revision: string | null;
  scope: ((ctx: Ctx) => MaybePromise<Record<string, ScopeValue>>) | null;
  fields: FieldDef[];
  columnOf: Map<string, string>;
  search: string[];
  defaults: SupabaseCollectionMapping['defaults'] | null;
  /** Fields read by `query`. */
  listFields: FieldDef[];
  count: 'exact' | 'planned' | 'estimated' | false;
  /** The rights hook, normalized: a rule, a probe, or both; the fields the rule reads. */
  rights: {
    rule: ((row: RightsRow, ctx: Ctx, answer: unknown) => MaybePromise<RecordRights>) | null;
    probe: { rpc: string; args?: RightsProbe['args'] } | null;
    fields: string[] | null;
  } | null;
  /** A relation target derived from `relations`: reads only. */
  readOnly: boolean;
};

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** True for a plain, unquoted Postgres identifier (the only names the adapter accepts). */
export function isIdentifier(name: unknown): name is string {
  return typeof name === 'string' && IDENT.test(name);
}

export class MappingError extends Error {
  constructor(message: string) {
    super(`@mosto-cms/adapter-supabase: ${message}`);
    this.name = 'MappingError';
  }
}

function ident(value: unknown, where: string): string {
  if (!isIdentifier(value)) {
    throw new MappingError(`${where} must be a plain column or table name (letters, digits, _), got ${JSON.stringify(value)}`);
  }
  return value;
}

function resolveOne(c: RecordCollectionDef, m: SupabaseCollectionMapping, where: string): ResolvedMapping {
  if (m == null || typeof m !== 'object') throw new MappingError(`${where} must be an object`);
  const known = new Set(['table', 'id', 'revision', 'scope', 'columns', 'search', 'relations', 'defaults', 'status', 'select', 'count', 'rights']);
  for (const k of Object.keys(m)) if (!known.has(k)) throw new MappingError(`${where}.${k} is not a mapping option`);
  const table = ident(m.table, `${where}.table`);
  const id = ident(m.id ?? 'id', `${where}.id`);
  const revision = ident(m.revision ?? 'updated_at', `${where}.revision`);
  if (m.scope !== undefined && typeof m.scope !== 'function') throw new MappingError(`${where}.scope must be a function (ctx) => ({ column: value })`);
  const rights = resolveRights(m.rights, `${where}.rights`, new Set(c.fields.map((f) => f.path)));
  if (m.defaults !== undefined && (m.defaults === null || (typeof m.defaults !== 'object' && typeof m.defaults !== 'function'))) {
    throw new MappingError(`${where}.defaults must be an object or a function`);
  }
  if (m.defaults && typeof m.defaults === 'object') {
    for (const col of Object.keys(m.defaults)) ident(col, `${where}.defaults key`);
  }
  if (m.count !== undefined && m.count !== false && !['exact', 'planned', 'estimated'].includes(m.count)) {
    throw new MappingError(`${where}.count must be "exact", "planned", "estimated" or false`);
  }

  const declared = new Map(c.fields.map((f) => [f.path, f]));
  const columns = m.columns ?? {};
  if (typeof columns !== 'object' || Array.isArray(columns)) throw new MappingError(`${where}.columns must be an object`);
  for (const path of Object.keys(columns)) {
    if (!declared.has(path)) throw new MappingError(`${where}.columns: "${path}" is not a field of "${c.key}"`);
  }
  const columnOf = new Map<string, string>();
  const fieldByColumn = new Map<string, string>();
  for (const f of c.fields) {
    const explicit = columns[f.path];
    if (explicit === undefined && !isIdentifier(f.path)) {
      throw new MappingError(`${where}.columns: field "${f.path}" of "${c.key}" needs a column (its path is not a column name)`);
    }
    const col = ident(explicit ?? f.path, `${where}.columns["${f.path}"]`);
    const other = fieldByColumn.get(col);
    if (other) throw new MappingError(`${where}.columns: "${f.path}" and "${other}" both map to column "${col}"`);
    if ((col === id || col === revision) && !f.readOnly) {
      throw new MappingError(`${where}.columns: "${f.path}" maps to the ${col === id ? 'id' : 'revision'} column "${col}": declare it readOnly`);
    }
    if (f.kind === 'relation' && f.target === c.key && col === id) {
      throw new MappingError(`${where}.columns: relation "${f.path}" cannot be the id column`);
    }
    fieldByColumn.set(col, f.path);
    columnOf.set(f.path, col);
  }

  const list = recordListConfig(c);
  let search: string[];
  if (m.search !== undefined) {
    if (!Array.isArray(m.search)) throw new MappingError(`${where}.search must be a list of column names`);
    search = m.search.map((s, i) => ident(s, `${where}.search[${i}]`));
    if (list.search.length > 0 && search.length === 0) {
      throw new MappingError(`${where}.search is empty but "${c.key}" declares search fields`);
    }
  } else {
    search = list.search.map((p) => columnOf.get(p) as string);
  }

  let listFields = c.fields;
  if (m.select !== undefined) {
    if (!Array.isArray(m.select)) throw new MappingError(`${where}.select must be a list of field paths`);
    for (const p of m.select) if (!declared.has(p)) throw new MappingError(`${where}.select: "${p}" is not a field of "${c.key}"`);
    const keep = new Set([...m.select, ...list.sort.fields]);
    if (list.sort.default) keep.add(list.sort.default.field);
    listFields = c.fields.filter((f) => keep.has(f.path));
  }

  if (m.status !== undefined) {
    if (!c.status) throw new MappingError(`${where}.status is set but "${c.key}" has no status block in the schema`);
    const col = ident(m.status.column, `${where}.status.column`);
    const expected = columnOf.get(c.status.field);
    if (col !== expected) {
      throw new MappingError(`${where}.status.column is "${col}" but the schema's status field "${c.status.field}" maps to "${expected}"`);
    }
    for (const k of ['published', 'draft'] as const) {
      if (m.status[k] !== undefined && m.status[k] !== c.status[k]) {
        throw new MappingError(`${where}.status.${k} is ${JSON.stringify(m.status[k])} but the schema says ${JSON.stringify(c.status[k])}`);
      }
    }
  }

  return {
    key: c.key,
    table,
    id,
    revision,
    scope: m.scope ?? null,
    fields: c.fields,
    columnOf,
    search,
    defaults: m.defaults ?? null,
    listFields,
    count: m.count ?? 'exact',
    rights,
    readOnly: false,
  };
}

function resolveRights(r: SupabaseCollectionMapping['rights'], where: string, declared: ReadonlySet<string>): ResolvedMapping['rights'] {
  if (r === undefined) return null;
  if (typeof r === 'function') return { rule: (row, ctx) => r(row, ctx), probe: null, fields: null };
  if (r == null || typeof r !== 'object' || Array.isArray(r)) throw new MappingError(`${where} must be a function (row, ctx) => rights, or { rpc?, args?, rule?, fields? }`);
  for (const k of Object.keys(r)) if (k !== 'rpc' && k !== 'args' && k !== 'rule' && k !== 'fields') throw new MappingError(`${where}.${k} is not an option (rpc, args, rule, fields)`);
  if (r.rpc === undefined && r.rule === undefined) throw new MappingError(`${where} needs rpc, rule, or both`);
  const fn = r.rpc === undefined ? null : ident(r.rpc, `${where}.rpc`);
  if (r.args !== undefined && typeof r.args !== 'function') throw new MappingError(`${where}.args must be a function (ids, ctx) => ({ name: value })`);
  if (r.args !== undefined && !fn) throw new MappingError(`${where}.args needs rpc`);
  if (r.rule !== undefined && typeof r.rule !== 'function') throw new MappingError(`${where}.rule must be a function (row, answer, ctx) => rights`);
  if (r.fields !== undefined) {
    if (!Array.isArray(r.fields) || !r.rule) throw new MappingError(`${where}.fields must be a list of field paths, with a rule`);
    for (const p of r.fields) if (!declared.has(p)) throw new MappingError(`${where}.fields: "${String(p)}" is not a field of this collection`);
  }
  const rule = r.rule;
  return {
    rule: rule ? (row, ctx, answer) => rule(row, answer, ctx) : null,
    probe: fn ? { rpc: fn, ...(r.args ? { args: r.args } : {}) } : null,
    fields: r.fields ? [...r.fields] : null,
  };
}

/** The read-only mapping of a relation target that has no mapping of its own. */
function deriveTarget(target: RecordCollectionDef, r: RelationMapping, where: string): ResolvedMapping {
  if (r == null || typeof r !== 'object') throw new MappingError(`${where} must be { table, id?, label, scope? }`);
  const table = ident(r.table, `${where}.table`);
  const id = ident(r.id ?? 'id', `${where}.id`);
  const label = ident(r.label, `${where}.label`);
  if (r.scope !== undefined && typeof r.scope !== 'function') throw new MappingError(`${where}.scope must be a function`);
  const titlePath = target.titleField ?? target.fields.find((f) => f.kind === 'text')?.path;
  if (!titlePath || titlePath.includes('{locale}')) {
    throw new MappingError(`${where}: the target "${target.key}" needs a plain titleField (or a text field) for the label, or a mapping of its own in collections`);
  }
  if (!target.fields.some((f) => f.path === titlePath)) {
    throw new MappingError(`${where}: the titleField "${titlePath}" of "${target.key}" is not one of its fields`);
  }
  const others = target.fields.filter((f) => f.path !== titlePath);
  if (others.length > 0) {
    throw new MappingError(`${where}: the target "${target.key}" declares more fields than the label (${others.map((f) => f.path).join(', ')}): map it in collections instead`);
  }
  const field = target.fields.find((f) => f.path === titlePath) as FieldDef;
  return {
    key: target.key,
    table,
    id,
    revision: null,
    scope: r.scope ?? null,
    fields: [field],
    columnOf: new Map([[titlePath, label]]),
    search: [label],
    defaults: null,
    listFields: [field],
    count: 'exact',
    rights: null,
    readOnly: true,
  };
}

/**
 * Check every mapping against the schema. Throws `MappingError` with a clear
 * message on the first problem: a record collection with no mapping, a mapping
 * of something that is not a record collection, an unknown field, a field with
 * no column, a name that is not a plain identifier…
 */
export function resolveMappings(schema: MostoCmsSchema, collections: Record<string, SupabaseCollectionMapping>): Map<string, ResolvedMapping> {
  if (schema == null || !Array.isArray(schema.collections)) throw new MappingError('options.schema must be the site schema');
  if (collections == null || typeof collections !== 'object') throw new MappingError('options.collections must be an object');
  const out = new Map<string, ResolvedMapping>();
  for (const [key, m] of Object.entries(collections)) {
    const c = getCollection(schema, key);
    if (!c) throw new MappingError(`collections.${key}: no collection "${key}" in the schema`);
    if (!isRecordCollection(c)) throw new MappingError(`collections.${key}: "${key}" is a file collection, not a record collection`);
    out.set(key, resolveOne(c, m, `collections.${key}`));
  }
  // Relation targets: mapped explicitly, or derived (read-only) from `relations`.
  for (const [key, m] of Object.entries(collections)) {
    const c = getCollection(schema, key) as RecordCollectionDef;
    const relations = m.relations ?? {};
    if (typeof relations !== 'object' || Array.isArray(relations)) throw new MappingError(`collections.${key}.relations must be an object`);
    for (const [path, r] of Object.entries(relations)) {
      const f = c.fields.find((x) => x.path === path);
      if (!f) throw new MappingError(`collections.${key}.relations: "${path}" is not a field of "${key}"`);
      if (f.kind !== 'relation') throw new MappingError(`collections.${key}.relations: "${path}" is not a relation field`);
      const target = getCollection(schema, f.target as string) as RecordCollectionDef;
      const where = `collections.${key}.relations["${path}"]`;
      const existing = out.get(target.key);
      if (existing && !existing.readOnly) {
        if (r?.table !== existing.table) {
          throw new MappingError(`${where}.table is "${r?.table}" but collections.${target.key}.table is "${existing.table}"`);
        }
        continue;
      }
      const derived = deriveTarget(target, r, where);
      if (existing && (existing.table !== derived.table || existing.id !== derived.id || existing.columnOf.get(derived.fields[0]!.path) !== derived.columnOf.get(derived.fields[0]!.path))) {
        throw new MappingError(`${where} disagrees with another relation to "${target.key}"`);
      }
      out.set(target.key, existing ?? derived);
    }
  }
  for (const c of schema.collections) {
    if (!isRecordCollection(c)) continue;
    if (!out.has(c.key)) {
      throw new MappingError(`record collection "${c.key}" has no mapping: add collections.${c.key} (or a relations entry if it is only a relation target)`);
    }
    for (const f of c.fields) {
      if (f.kind === 'relation' && !out.has(f.target as string)) {
        throw new MappingError(`relation "${c.key}.${f.path}" targets "${f.target}", which has no mapping`);
      }
    }
  }
  return out;
}

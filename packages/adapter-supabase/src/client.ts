/**
 * The part of a Supabase (PostgREST) client this adapter uses, typed
 * structurally: any `@supabase/supabase-js` v2 client fits, typed with your
 * generated `Database` or not (a type test checks both), and so does any other
 * object with the same builder methods. No dependency on a Supabase version.
 *
 * Two views of the same object:
 * - `SupabaseLike` is what the host passes. Value parameters are typed
 *   `never` on purpose: supabase-js types them from your database schema, and
 *   only `never` accepts every schema (checking them would also hit
 *   TypeScript's instantiation depth limit on untyped clients).
 * - `PostgrestClientLike` is what the adapter calls, with plain value types.
 *   The in-memory fake (`@mosto-cms/adapter-supabase/testing`) implements it.
 */

/** A PostgREST error as supabase-js reports it (`error` of a response). */
export type PostgrestErrorLike = {
  message: string;
  /** Postgres SQLSTATE (`42501`, `23505`…) or a PostgREST code (`PGRST116`…). */
  code?: string;
  details?: string | null;
  hint?: string | null;
};

/** What awaiting a builder gives. */
export type PostgrestResponseLike = {
  data: unknown;
  error: PostgrestErrorLike | null;
  count?: number | null;
  status?: number;
};

type Count = 'exact' | 'planned' | 'estimated';
type Then = (onfulfilled?: (value: PostgrestResponseLike) => unknown, onrejected?: (reason: unknown) => unknown) => unknown;

/** A filter builder as the adapter calls it: chainable, awaitable. */
export interface PostgrestFilterLike {
  then: Then;
  eq(column: string, value: string | number | boolean): PostgrestFilterLike;
  is(column: string, value: null | boolean): PostgrestFilterLike;
  gte(column: string, value: string | number): PostgrestFilterLike;
  lte(column: string, value: string | number): PostgrestFilterLike;
  ilike(column: string, pattern: string): PostgrestFilterLike;
  /** A PostgREST logic tree, without the outer parentheses: `a.eq.1,b.is.null`. */
  or(filters: string): PostgrestFilterLike;
  /** `column=operator.value`, the value passed through as written. */
  filter(column: string, operator: string, value: string): PostgrestFilterLike;
  order(column: string, options?: { ascending?: boolean }): PostgrestFilterLike;
  range(from: number, to: number): PostgrestFilterLike;
  limit(count: number): PostgrestFilterLike;
  /** After `insert`, `update` or `delete`: return the written rows. */
  select(columns?: string): PostgrestFilterLike;
  single(): { then: Then };
  maybeSingle(): { then: Then };
}

/** `from(table)` as the adapter calls it. */
export interface PostgrestQueryLike {
  select(columns?: string, options?: { count?: Count; head?: boolean }): PostgrestFilterLike;
  insert(values: Record<string, unknown>): PostgrestFilterLike;
  update(values: Record<string, unknown>): PostgrestFilterLike;
  delete(): PostgrestFilterLike;
}

/** The client as the adapter calls it. */
export interface PostgrestClientLike {
  from(relation: string): PostgrestQueryLike;
  /** A database function exposed by PostgREST (only for a `rights` probe). */
  rpc?(fn: string, args?: Record<string, unknown>): { then: Then };
  /** Supabase Storage, for `gallery` mappings (photos). */
  storage?: StorageClientLike;
}

/** A Storage error as supabase-js reports it (`StorageApiError`, `StorageUnknownError`). */
export type StorageErrorLike = {
  message: string;
  name?: string;
  /** HTTP status of the Storage API answer. */
  status?: number;
  /** Storage's own code, as a string (`"403"` for a row-level security refusal, `"409"`, `"413"`…). */
  statusCode?: string;
};

export type StorageResponseLike = { data: unknown; error: StorageErrorLike | null };

/** One bucket, as the adapter calls it (`client.storage.from(bucket)`). */
export interface StorageBucketLike {
  upload(path: string, body: Uint8Array, options?: { contentType?: string; upsert?: boolean; cacheControl?: string }): PromiseLike<StorageResponseLike>;
  /** Deletes what the caller may delete; `data` lists the objects actually deleted. */
  remove(paths: string[]): PromiseLike<StorageResponseLike>;
  /** Objects of a folder the caller may see (`name` relative to the folder; folders have `id: null`). */
  list(path?: string, options?: { limit?: number; offset?: number }): PromiseLike<StorageResponseLike>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
}

export interface StorageClientLike {
  from(bucket: string): StorageBucketLike;
}

/* ------------------------- what the host passes ------------------------- */

/**
 * The client the host passes: the signed-in user's own Supabase client
 * (`createServerClient` of `@supabase/ssr`, or `createClient` with the user's
 * access token). Never a service-role client: the adapter refuses one when it
 * can tell (see `assertNotServiceRole`).
 *
 * Only the four entry points are checked here; their builders are checked at
 * run time (a missing method is a clear error, not a crash).
 */
export interface SupabaseLike {
  from(relation: string): {
    select(columns?: string, options?: { count?: Count; head?: boolean }): unknown;
    insert(values: never): unknown;
    update(values: never): unknown;
    delete(): unknown;
  };
  /** Only needed by a `rights` probe (`{ rpc }`). */
  rpc?(fn: never, args?: never): unknown;
  /** Needed for `gallery` mappings only (checked at run time). */
  storage?: { from(bucket: string): unknown };
}

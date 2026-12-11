---
'@mosto-cms/adapter-supabase': patch
---

Record collections, part 2: `@mosto-cms/adapter-supabase`, the record adapter for Supabase.

- `createSupabaseRecordAdapter({ schema, client, collections, onError })`: record collections
  on the host's own tables (no CMS tables, no migration). `client(ctx)` returns the signed-in
  user's own Supabase client on every call, so row-level security decides; a client built with
  a service-role JWT or an `sb_secret_` key is refused before any query.
- A mapping per collection in the host's code (never in the schema): `table`, `id`,
  `revision` (default `updated_at`), `scope` (columns always filtered and inserted, e.g. the
  caller's team), `columns`, `search`, `relations` (read-only relation targets), `defaults`,
  `status`, `select`, `count`, `rights`. Checked against the schema when the adapter is
  created: unknown fields, missing columns, non-identifier names and unmapped record
  collections fail with a clear error.
- The zero-row rule: an update or delete that changed nothing is read back and reported as
  `not_found`, `conflict` or `forbidden`, never as saved.
- Search and filters built only from mapped column names, with every user value quoted or
  passed verbatim; keyset cursor pages that stay stable while rows are added or removed;
  optional exact or estimated totals.
- Database errors become the core's codes with generic messages; the raw error goes to
  `onError` on the server.
- `@mosto-cms/adapter-supabase/testing`: `createFakeSupabase` (an in-memory fake of a Supabase
  client that parses the PostgREST grammar and mimics row-level security) and
  `fakeContractSetup` for `runRecordAdapterContract`.

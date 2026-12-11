# @mosto-cms/adapter-supabase

## Unreleased

### Patch Changes

- First version: `createSupabaseRecordAdapter({ schema, client, collections })`, record
  collections on the host's own Supabase tables through the signed-in user's own client (RLS
  decides). Mapping per collection (`table`, `id`, `revision`, `scope`, `columns`, `search`,
  `relations`, `defaults`, `status`, `select`, `count`, `rights`) checked against the schema at
  creation; service-role clients refused; zero-row updates and deletes diagnosed as
  `not_found`, `conflict` or `forbidden`; keyset cursor pages; database errors mapped to the
  core's codes with no database text. `@mosto-cms/adapter-supabase/testing`: an in-memory fake
  of a Supabase client and the contract setup. Passes the core's record adapter contract on
  the fake; not yet run against a real project.

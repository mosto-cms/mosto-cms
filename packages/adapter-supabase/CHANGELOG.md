# @mosto-cms/adapter-supabase

## 0.1.0-alpha.6

### Patch Changes

- Record history: the `history` option (`table`, `columns`, `scope`, `redact`, `limit`,
  `maxStringLength`; per collection override or `false`): one row per successful write with
  the user's own client, `history_failed` warning and `onError` (`historyWrite`) when it cannot
  be stored, keyset pages, bulk sizes. Generic SQL: docs/sql/record-history.sql. The fake gains
  `jsonb`; `fakeHistoryContractSetup`.
- Row rights: `rights` is a rule on the row, a database probe `{ rpc, args? }` (one request
  per page, answers the editable ids or `{ id, update, remove }` rows) or a probe plus a rule
  `{ rpc, args?, rule, fields? }` (`fields`: what the rule reads, no re-read when the list has them); never one request per row, never a service key. The fake client
  supports `rpc` (`functions`). Bulk changes use the existing zero-row rule per entry.
- Photos: a `gallery` mapping (child table + Storage bucket, the user's own client for both).
  File first then row on upload (with cleanup), file first then row on remove, positions
  rewritten on reorder (not atomic; put back on failure), random uuid object names. The fake
  gains Storage; `fakeMediaContractSetup` runs the media contract. See the README.

## 0.1.0-alpha.5

### Patch Changes

- First version: `createSupabaseRecordAdapter({ schema, client, collections })`, record
  collections on the host's own Supabase tables through the signed-in user's own client (RLS
  decides). Mapping per collection (`table`, `id`, `revision`, `scope`, `columns`, `search`,
  `relations`, `defaults`, `status`, `select`, `count`, `rights`) checked against the schema at
  creation; service-role clients refused; zero-row updates and deletes diagnosed as
  `not_found`, `conflict` or `forbidden`; keyset cursor pages; database errors mapped to the
  core's codes with no database text. `@mosto-cms/adapter-supabase/testing`: an in-memory fake
  of a Supabase client and the contract setup. Passes the core's record adapter contract on
  the fake.

- A unique-constraint error names the first mapped column of the key, with the issue code
  `unique`: a composite key led by a scope column (`account_id, slug`) now points at the field
  instead of a generic `conflict`. Supabase hides the key columns of unique and foreign-key
  errors (`details` null or without the columns): the field is then read from the constraint
  name (`<table>_<columns>_key`, `_fkey`).
- Checked by hand on a real Supabase project with row-level security before this release:
  zero-row updates and deletes (`forbidden`, `not_found`, `conflict`), `timestamptz` revisions
  sent back verbatim, backslash-escaped quotes in `or()` and `in.()`, the search `or()` ANDed
  with the keyset `or()`, keyset pages with null sort values, `RETURNING` under row-level
  security, `22P02` on a malformed id, and the service-key guard (no query runs).

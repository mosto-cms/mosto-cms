---
'@mosto-cms/core': patch
'@mosto-cms/adapter-supabase': patch
'@mosto-cms/admin': patch
'@mosto-cms/next': patch
---

Record collections: roles, per-row rights and bulk changes.

- Core: schema blocks `rowRights` (per-row rights asked once per page, opt-in), `bulk`
  (`status`, `fields` with optional `values`, `delete`) and `preview` (`{ url }` with `{id}` /
  `{field}` placeholders); `getEntry` takes `withPermissions`; new operations `updateEntries`
  and `deleteEntries` (1-50 items, each with its `baseRevision`, run entry by entry, never
  atomic, one result per entry, one revalidation per call with the written ids; AI never
  deletes, AI updates need `onBehalfOf` and a revision per item); capabilities `bulkUpdate`,
  `bulkDelete`; `RecordAdapter.permissions` gets the page's entries; the memory adapter checks
  the row after an update too (like `WITH CHECK`); the contract suite checks row rights and bulk
  results.
- adapter-supabase: `rights` is a rule on the row (no extra request when the page has the
  values), a database probe `{ rpc, args? }` (one request per page) or both `{ rpc, args?, rule, fields? }`
  (`fields`: what the rule reads, so a list that holds them is not read again);
  the fake client supports `rpc`.
- admin: row selection (checkbox column, select every row shown, select none), a bulk bar with
  the declared actions, a confirmation with the count, a per-row report with reasons and
  "retry the ones that failed", locked read-only rows and forms, a "view on the site" link,
  English and Italian, phone layout.
- next: the host's roles are matched against each collection's `roles` (doc).

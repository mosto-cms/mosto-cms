---
'@mosto-cms/core': patch
'@mosto-cms/adapter-supabase': patch
'@mosto-cms/admin': patch
---

Record history: who changed what, when, before and after, for record collections.

- Core: every record write passes `ctx.audit` (actor `human`/`ai`, id, label at the time,
  `onBehalfOf` for AI, the `batchId` and ids of a bulk call) and `ctx.warn` to the adapter. A
  history that cannot be stored never undoes the write: the result carries
  `warnings: ['history_failed']` (bulk: per item and per call; bulk results also give
  `batchId`). `entryHistory` takes `cursor`, answers `{ entries, next? }`, defaults to 50
  (max 100), needs a readable entry (`not_found`), validates its input and cleans the
  adapter's answer (fence, photo actions on declared galleries only). New ops in entries:
  `media_upload`, `media_reorder`, `media_alt`, `media_remove`; entries gain `id`, `label`,
  `media`, `batchId`, `batchSize`, `truncated` / `redacted` changes. Optional
  `RecordAdapter.hasHistory(c)`. Shared helpers (`auditOf`, `historyDiff`,
  `mediaHistoryDiff`, `historyChanges`, `readMediaHistory`, `storedHistoryValue`). The memory
  adapter stores only changed fields, photo actions, batch ids, supports `history: { redact,
  maxStringLength, seed }` or `false`, `failNextHistory()` and `historyOf()`.
  `runRecordHistoryContract` in `@mosto-cms/core/testing`.
- Supabase adapter: the `history` option (adapter-wide, overridable or `false` per
  collection): `{ table, columns?, scope?, redact?, limit?, maxStringLength? }`. One row per
  successful write with the user's own client, one read before each write (one per bulk call),
  photo actions summarised, keyset pages, bulk sizes. Generic SQL with row-level security:
  `docs/sql/record-history.sql`. The fake gains `jsonb` columns.
- Admin: a History panel under the record form (who, AI badge, when, before/after table, bulk
  grouping, Load more, "Use this value" as an unsaved change, read-only rows included, it/en,
  phone layout).

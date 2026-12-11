---
'@mosto-cms/core': patch
'@mosto-cms/next': patch
'@mosto-cms/admin': patch
---

Record collections (schema version 2, protocol `mosto-cms/2`): the core.

- Schema v2: a collection can be `storage: "records"`: its entries live in the host app's own
  store (a database table), reached through a `RecordAdapter`. New field kinds for record
  collections: `number` (`min`, `max`, `step`, `integer`), `boolean`, `select` (`options`),
  `date` (`time`), `relation` (`target`), plus `readOnly`. Record collections get a `list` block
  (`columns`, `search`, `filters`, `sort`, `pageSize`), a `status` mapping (one online/offline
  toggle) and `roles` (`read`, `write`, `delete` by the host's role names). Where a collection
  lives (tables, columns) stays in the host's code, never in the schema. Every v1 schema stays
  valid and behaves as before; the JSON Schema covers both versions.
- New operations for `mosto-cms/2` clients: `queryEntries` (search, declared filters, sort,
  cursor pages, optional total, optional per-row rights), `getEntry`, `createEntry`,
  `updateEntry` (partial, optimistic locking with `baseRevision`), `deleteEntry`,
  `entryHistory`. Every value is checked against the schema before the store is called
  (`validation_failed` with `details.issues`, a new error code); the fence applies to reads too.
  AI callers never delete and every AI write names the person it acts for (`onBehalfOf`).
- Version negotiation: a client asks for `mosto-cms/2` with `X-Mosto-Protocol: mosto-cms/2`.
  Every other client gets `mosto-cms/1` byte for byte as before: no record collections, no
  record operations (`negotiateProtocol`, `PROTOCOL_HEADER`).
- Public types and interfaces: `Principal`, `Ctx`, `Query`, `Filter`, `Sort`, `RecordEntry`,
  `Values`, `RecordAdapter`, `MediaAdapter` (interface only), `RecordWriteEvent`.
  `createMemoryRecordAdapter` for tests and demos; `@mosto-cms/core/testing` exports the
  record adapter contract suite (`runRecordAdapterContract`, `recordAdapterContract`) that every
  adapter should pass.
- `@mosto-cms/next`: `defineMostoCms({ records: { adapter, revalidate } })`; the route handler
  negotiates the version, passes the caller (host user and roles, or a connector key with
  `X-Mosto-On-Behalf-Of` when acting as AI) to the adapter and calls `revalidate` with
  `{ op, collection, ids }` after each record write. Discovery lists `protocols` on sites with
  record collections. The reader refuses record collections (read them from their own store).
- Type change: `CollectionDef` is now `FileCollectionDef | RecordCollectionDef`; code that
  reads `.file` narrows with `isFileCollection()`.

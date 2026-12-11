# Record collections

**Status:** draft, protocol `mosto-cms/2`, implemented by `@mosto-cms/core` and `@mosto-cms/next`
(since `0.1.0-alpha.5`, with `@mosto-cms/adapter-supabase`).
Breaking changes before `1.0` are possible and will be listed in the changelog.

A **file collection** keeps its entries in a JSON file of the site repository: every publish is
a git commit. That is right for page copy and a handful of boats or tours. It is wrong for
hundreds of rows edited every day by several people, with search, filters, typed columns and
per-row permissions: that data lives in a database.

A **record collection** (`"storage": "records"`, schema version 2) keeps its entries in the
host app's own store, reached through a `RecordAdapter`. The schema, the fence, the validation
and the protocol are the same for every store; the adapter only talks to the store.

| | File collection | Record collection |
|---|---|---|
| Where entries live | a JSON file in the repo | the host's store (a table), via a `RecordAdapter` |
| Saving | the editor's changes, all at once, in one commit (`publish`) | one entry at a time (`createEntry`, `updateEntry`, `deleteEntry`), or a selection entry by entry (`updateEntries`, `deleteEntries`) |
| Concurrency | `before` values, file revisions | the entry's `revision` (`baseRevision`) |
| Field kinds | text, multiline, image, video, url, list, imageList | the same, plus number, boolean, select, date, relation |
| Lists | every entry (`listEntries`) | search, filters, sort, cursor pages (`queryEntries`) |
| Permissions | the caller's scope | the scope, the collection's `roles`, and the store's own rules (row-level security) |
| History | git history, `revert` | the store's audit trail: who, when, before and after (`entryHistory`, section 8) |
| Clients | `mosto-cms/1` and `/2` | `mosto-cms/2` only |

The full specification is section 7 of [`protocol.md`](protocol.md). Everything below uses fake
data.

---

## 1. A worked example

A small shop wants its catalogue in the CMS. Products live in its database; each product has a
supplier. Two roles exist in the shop's own app: `editor` (everything) and `contributor` (may
add and change products, not delete them).

### 1.1 The schema (`mosto-cms.schema.json`)

```json
{
  "version": 2,
  "locales": ["en", "it"],
  "collections": [
    {
      "key": "home",
      "file": "content/home.json",
      "idField": "id",
      "type": "single",
      "label": "Home page",
      "fields": [{ "path": "en.hero.title", "kind": "text", "label": "Hero title" }]
    },
    {
      "key": "products",
      "storage": "records",
      "label": { "en": "Products", "it": "Prodotti" },
      "titleField": "{locale}.name",
      "fields": [
        { "path": "en.name", "kind": "text", "label": "Name (EN)", "required": true, "maxLength": 80 },
        { "path": "it.name", "kind": "text", "label": "Name (IT)" },
        { "path": "description", "kind": "multiline", "label": "Description" },
        { "path": "price", "kind": "number", "label": "Price", "min": 0, "step": 0.01, "ai": { "locked": true } },
        { "path": "stock", "kind": "number", "label": "Stock", "integer": true, "min": 0 },
        {
          "path": "state",
          "kind": "select",
          "label": "State",
          "options": [
            { "value": "draft", "label": "Draft" },
            { "value": "live", "label": "Live" },
            { "value": "retired", "label": "Retired" }
          ]
        },
        { "path": "launchedOn", "kind": "date", "label": "Launch date" },
        { "path": "supplier", "kind": "relation", "label": "Supplier", "target": "suppliers" },
        { "path": "cover", "kind": "image", "label": "Cover" },
        { "path": "updatedAt", "kind": "date", "time": true, "label": "Last change", "readOnly": true }
      ],
      "list": {
        "columns": ["cover", "en.name", "state", "price", "stock"],
        "search": ["en.name", "it.name", "description"],
        "filters": [
          { "field": "state", "op": "in" },
          { "field": "supplier", "op": "eq" },
          { "field": "price", "op": "range", "label": "Price" }
        ],
        "sort": { "fields": ["en.name", "price", "updatedAt"], "default": { "field": "updatedAt", "dir": "desc" } },
        "pageSize": 25
      },
      "status": { "field": "state", "published": "live", "draft": "draft" },
      "roles": { "read": ["editor", "contributor"], "write": ["editor", "contributor"], "delete": ["editor"] },
      "rowRights": true,
      "bulk": { "status": true, "fields": [{ "field": "state", "values": ["retired"] }, { "field": "supplier" }], "delete": true },
      "preview": { "url": "/shop/{id}" }
    },
    {
      "key": "suppliers",
      "storage": "records",
      "label": "Suppliers",
      "titleField": "name",
      "fields": [{ "path": "name", "kind": "text", "label": "Name", "required": true }],
      "list": { "search": ["name"], "sort": { "fields": ["name"], "default": { "field": "name", "dir": "asc" } } }
    }
  ]
}
```

`rowRights`, `bulk` and `preview` are explained in section 7. The schema says what can be
edited and how it looks. Nothing in it says where products are stored: table names, columns, buckets and keys belong to the adapter configuration in the
host's code, never to the schema.

### 1.2 The host configuration (`mosto-cms.config.ts`)

```ts
import { defineMostoCms } from '@mosto-cms/next';
import { githubAdapterFromEnv } from '@mosto-cms/adapter-github';
import schema from './mosto-cms.schema.json';
import { shopRecordAdapter } from './lib/cms-records';   // your RecordAdapter (section 3)
import { currentShopUser } from './lib/auth';           // your own session

export const cms = defineMostoCms({
  schema,
  adapter: (env) => githubAdapterFromEnv(env)!,         // file collections, as before
  auth: {
    // One login: the person signed in to the shop's app, with their roles.
    async resolvePrincipal(request) {
      const user = await currentShopUser(request);
      if (!user) return null;
      return { id: user.id, email: user.email, name: user.name, roles: user.roles };
    },
    signInUrl: '/sign-in',
  },
  records: {
    adapter: shopRecordAdapter,
    // After every record write: expire what shows products (a route handler: revalidateTag, not updateTag).
    async revalidate({ collection }) {
      const { revalidateTag } = await import('next/cache');
      revalidateTag(`shop:${collection}`, { expire: 0 });
    },
  },
});
```

Without `records`, record collections are hidden from every client, and nothing else changes.

### 1.3 Calling it

The admin, a script or a connected platform asks for `mosto-cms/2` with a header. Without it,
the site answers exactly as before (no record collections, no record operations).

```http
POST /api/mosto-cms
Content-Type: application/json
X-Mosto-Protocol: mosto-cms/2

{ "op": "queryEntries", "input": {
    "collection": "products",
    "search": "lamp",
    "filters": [{ "field": "state", "op": "in", "value": ["live", "draft"] },
                { "field": "price", "op": "range", "value": { "max": 300 } }],
    "sort": [{ "field": "price", "dir": "asc" }],
    "limit": 2, "withTotal": true, "withPermissions": true, "locale": "it" } }
```

```json
{ "ok": true, "protocol": "mosto-cms/2", "result": {
  "entries": [
    { "id": "p-104", "title": "Lampada blu", "revision": "2026-03-02T09:14:11.120Z",
      "values": { "en.name": "Blue lamp", "it.name": "Lampada blu", "price": 49.9, "stock": 12, "state": "live", "supplier": "s-7" },
      "can": { "update": true, "remove": false } },
    { "id": "p-212", "title": "Lampada da tavolo", "revision": "2026-03-01T17:40:02.004Z",
      "values": { "en.name": "Desk lamp", "it.name": "Lampada da tavolo", "price": 89, "stock": 0, "state": "draft", "supplier": "s-2" },
      "can": { "update": true, "remove": false } }
  ],
  "total": 5,
  "next": "eyJvIjoyfQ" } }
```

Send `next` back as `cursor` for the following page. Then, to save one product:

```json
{ "op": "updateEntry", "input": { "collection": "products", "id": "p-212",
  "values": { "stock": 30, "state": "live" }, "baseRevision": "2026-03-01T17:40:02.004Z" } }
```

The answer has the new `revision` and the saved entry. If someone saved `p-212` in between:
`409 conflict` (re-read and retry). If the store refuses the row (the person may not change it):
`403 forbidden`. A wrong value never reaches the store:

```json
{ "ok": false, "protocol": "mosto-cms/2", "error": { "code": "validation_failed",
  "message": "1 invalid value for \"products\": stock expects a whole number",
  "details": { "collection": "products", "issues": [{ "path": "stock", "code": "integer", "message": "expects a whole number" }] } } }
```

---

## 2. What the core guarantees (whatever the adapter)

- **The fence.** Only declared fields are written or returned. An undeclared path, a
  `readOnly` field, or an `ai.locked` field written by AI is `field_not_editable`.
- **Validation first.** Every value is checked against the schema (kind, required, lengths,
  number range and step, integer, select options, date format) before the adapter is called;
  all problems come back at once (`validation_failed`, `details.issues`). The store's own
  constraints are a second check.
- **Coarse access.** The caller's scope (`write`, `collections`, `actor`) and the collection's
  `roles` are applied before the adapter is called.
- **AI rules.** An AI caller never deletes (`forbidden`, whatever its scope), every AI write
  names the person it acts for (`onBehalfOf`), and an AI update sends `baseRevision`.
- **Queries** reach the adapter already checked: only declared filters and sort fields, values
  of the right type, the default sort applied, `limit` between 1 and 200.
- **Revalidation.** After each successful write, the host's `revalidate` hook gets
  `{ op, collection, ids }`; once per bulk call, with only the ids that were written. A failing
  hook never turns a saved write into an error.
- **Bulk changes are per entry** (section 7): never atomic, one honest result per entry.
- **Version negotiation.** `mosto-cms/1` clients never see record collections.

---

## 3. Writing a `RecordAdapter`

```ts
import type { RecordAdapter } from '@mosto-cms/core';

interface RecordAdapter {
  readonly name: string;
  query(c, q: Query, ctx): Promise<{ entries: RecordEntry[]; total?: number; next?: string }>;
  get(c, id, ctx): Promise<RecordEntry | null>;
  create(c, values: Values, ctx): Promise<{ id: string; revision: string }>;
  update(c, id, values: Values, ctx & { baseRevision? }): Promise<{ revision: string }>;
  remove(c, id, ctx & { baseRevision? }): Promise<void>;
  permissions?(c, ids, ctx, entries?): Promise<Record<string, { update: boolean; remove: boolean }>>;   // for the UI, once per page
  history?(c, id, ctx & { limit, cursor? }): Promise<RecordHistoryEntry[] | { entries, next? }>; // an audit trail (section 8)
  hasHistory?(c): boolean;                                                                     // which collections keep one
}
```

`c` is the collection definition from the schema (`RecordCollectionDef`); map its `key` and its
field paths to your tables and columns in the adapter's own configuration. `ctx.principal` is
the caller (`id`, `email`, `name`, `roles`, `access`, `via`, `onBehalfOf`); `ctx.request` is
the incoming request when there is one.

**The contract** (the shared test suite checks every point):

1. **The caller's own identity.** Run every call as the person in `ctx.principal`, with their
   own session (for a database with row-level security: their own client), so the store's
   rules decide row by row. Never use a key that bypasses those rules for a user-facing call.
2. **A refused write never resolves.** When an update or delete changes zero rows, find out
   why and throw a `CmsError`: `not_found` (no such row, or the caller cannot see it),
   `conflict` (the row's revision is not `baseRevision`), `forbidden` (the caller may not
   change it). With row-level security a refused UPDATE returns no error and no rows: check
   the affected rows, always.
3. **Revisions.** Every entry has an opaque `revision` string (an `updated_at` timestamp kept
   by a trigger works). It MUST change on every successful update. With `baseRevision`, write
   only if the row is still at it (`... where id = $1 and updated_at = $2`).
4. **Partial updates.** `update` changes only the given fields. `null` clears a field.
5. **Values** are keyed by field path and already validated: numbers are numbers, booleans
   booleans, dates `YYYY-MM-DD` (or RFC 3339 with `time`), a relation is the target's id.
   Return the same types (a numeric column as a JSON number, a date column as `YYYY-MM-DD`).
6. **Queries.** Search: case-insensitive "contains" on any of the collection's `list.search`
   fields (escape `%` and `_` in a SQL `LIKE`). Filters (all must match): `eq` (`null` means
   "is empty"), `in`, `gte` and `lte` (inclusive), `range` (`min` and/or `max`, inclusive).
   Sort in the given order, then by id ascending, so pages are stable. `limit` is the page size;
   `next` is an opaque cursor (offset or keyset, your choice), absent on the last page;
   `total` when asked (`withTotal`) and affordable.
7. **Ids** are strings in the protocol: stringify numeric keys.
8. **Errors.** Throw `CmsError` with `forbidden`, `conflict`, `not_found`, `validation_failed`
   (a store constraint, with `details.issues` when you can map it to a field) or
   `unsupported`. Anything else becomes `internal`.
9. **Row rights (optional).** `permissions(c, ids, ctx, entries)` says what the caller may do
   on each id, with the SAME rule as the store (an id you leave out gets no rights). The core
   calls it at most once per page (only for collections with `rowRights: true`); `entries` are
   the entries it just read, so a rule on row values needs no second read. Keep it to one
   round trip per call, never one per row. A hint for the UI: writes are still checked by the
   store.

Bulk changes need nothing more from an adapter: the core runs `update` / `remove` once per
entry and turns each answer into that entry's result.

**Test it with the contract suite** (fake data, no network of its own):

```ts
// my-adapter.test.ts
import { describe, it } from 'vitest';
import { runRecordAdapterContract } from '@mosto-cms/core/testing';

runRecordAdapterContract(
  async (fixture) => {
    // 1. create a fresh table for fixture.collection (key "items") and load fixture.rows (ids as given);
    // 2. enforce the fixture rule in the STORE: role "editor" may do everything; role "contributor"
    //    reads every row but creates, updates and deletes only rows whose `owner` is its principal id;
    // 3. return the adapter (and how a principal becomes a call context, if it needs more than { principal }).
    return { adapter: myAdapter(), ctxFor: (principal) => ({ principal }), teardown: () => dropTable() };
  },
  { describe, it, name: 'my adapter', timeout: 30_000 },
);
```

`recordAdapterContract(setup)` returns the same cases as plain `{ name, run }` objects for any
other runner; `recordContractFixture()` gives the fixture (schema, rows, principals) and
`contractCanWrite(row, ctx)` the access rule as code. The core's own
`createMemoryRecordAdapter({ rows, canRead, canWrite })` passes the suite: use it in tests and
demos, and as a reference. For Supabase (or any PostgREST API) use `@mosto-cms/adapter-supabase`
(section 6) instead of writing one.

---

## 4. Building a client (an admin list and form)

`@mosto-cms/admin` already does all of this: see [`admin-records.md`](admin-records.md) for
what it shows for a record collection and how to mount it inside your own app. The rules below
are for any other client.

- Send `X-Mosto-Protocol: mosto-cms/2` on every call; check that the answer's `protocol` is
  `mosto-cms/2`.
- `describe` → collections with `storage` and, for records, `capabilities` (`create`,
  `update`, `delete`, `history`, `permissions`): hide the buttons the caller cannot use.
- `listEditableFields` → for each record collection `fields`, `titleField`, `status` and `list`
  with every default applied (`columns`, `search`, `filters`, `sort`, `pageSize`).
- List view: `queryEntries` with the search box, the declared filters, the sort, `limit` =
  `pageSize`, `cursor` = the previous `next`. Ask `withPermissions: true` to grey out rows the
  caller may not change (`can`); the store stays the real gate.
- Form: `getEntry`, then `updateEntry` with only the changed fields and the `baseRevision`
  you read. On `validation_failed` show each `details.issues[].message` next to its `path`; on
  `conflict` offer to reload; on `forbidden` say the change was refused (never "saved").
- A `relation` field: pick an entry of `target` with `queryEntries` on that collection.
- `status`: one online/offline toggle that writes `status.published` or `status.draft` to
  `status.field`.
- `readOnly` fields: show them, never send them.
- Bulk (when `capabilities.bulkUpdate` / `bulkDelete`): a selection of entries, the actions of
  the `bulk` block, a confirmation that says how many, then `updateEntries` / `deleteEntries`
  with each entry's `revision` as `baseRevision`, in calls of at most 50. Show every
  `ok: false` result with its reason; never report a partial result as done.

---

## 5. Photos: the `gallery` kind and the `MediaAdapter`

A record collection can hold photos in a `gallery` field: an ordered list of
`{ id, url, alt, position }` (position 0 is the cover). Photos live outside the record's own row
(child rows plus files in a bucket), so they are changed one action at a time, each saved at
once, never through `createEntry` / `updateEntry`:

```json
{ "path": "photos", "kind": "gallery", "label": "Photos",
  "maxItems": 12, "maxBytes": 3000000, "accept": ["image/jpeg", "image/webp"],
  "altRequired": false, "altMaxLength": 250 }
```

| Option | Default | Meaning |
|---|---|---|
| `accept` | jpeg, png, webp, avif | Allowed types (gif also possible). The core checks the declared type AND the file's first bytes. |
| `maxBytes` | 3,000,000 | Max size of one file. The file travels as base64 in the JSON request (+33%): on Vercel, whose functions refuse bodies over 4.5 MB, keep it at or under about 3.3 MB. |
| `maxItems` | 30 | Max photos per record. |
| `altRequired` | false | Every photo needs a description. |
| `altMaxLength` | 250 | Max characters of a description. |

A gallery cannot be `required` (a new record has no photos until it is created), cannot be
searched, filtered or sorted, and may be a list column (the list shows the cover).

```ts
await cms.uploadRecordMedia({ collection: 'products', id, field: 'photos', contentType: 'image/webp', dataBase64, alt: 'Front' });
await cms.reorderRecordMedia({ collection: 'products', id, field: 'photos', order: [c, a, b] });   // every id, first = cover
await cms.updateRecordMedia({ collection: 'products', id, field: 'photos', mediaId: a, alt: null });
await cms.removeRecordMedia({ collection: 'products', id, field: 'photos', mediaId: b });            // never by AI
```

Each successful photo action calls `revalidate` with `op` = the operation name, `ids: [record id]`,
`field` and `mediaIds`, like record writes (map it to the same cache tags).

### 5.1 Writing a `MediaAdapter`

Expose it as `media` on your `RecordAdapter`:

```ts
interface MediaAdapter {
  list(c, field, recordId, ctx): Promise<MediaItem[]>;                    // ordered by position, then id
  covers(c, field, recordIds, ctx): Promise<Record<string, MediaItem>>;   // first photo per record, for lists
  upload(c, field, recordId, file: { bytes, contentType, ext, size, alt }, ctx): Promise<MediaItem>;
  reorder(c, field, recordId, ids, ctx): Promise<void>;
  update(c, field, recordId, mediaId, { alt }, ctx): Promise<void>;
  remove(c, field, recordId, mediaId, ctx): Promise<void>;
  clear(c, field, recordId, ctx): Promise<{ removed: number }>;           // before deleteEntry removes the record
}
```

Rules (checked by `runMediaAdapterContract` in `@mosto-cms/core/testing`):

- Run with the caller's own identity; a refused write throws (`forbidden`, `not_found`,
  `conflict`), never resolves.
- **Upload: the file first, then its row at the end.** If the row is refused, delete the file
  again (compensation); if even that fails, `partial_failure`. The stored name comes from a
  random id and the checked type (`<uuid>.<ext>`), never from the uploader's file name.
- **Remove: the file FIRST, then the row** (storage permissions usually check the parent
  record; a file whose row is gone can no longer be found). A failure after the file is gone is
  `partial_failure`, never a success.
- **Reorder:** `ids` is every photo exactly once; a foreign or missing id is `conflict`; after
  it, positions have no duplicates.
- **Clear:** every file of the record (also files no row lists), before the record is deleted;
  nothing removable while files exist is `forbidden`.

`createMemoryRecordAdapter({ media: true })` is the reference implementation (it also keeps the
uploaded bytes for demos: `adapter.object(path)`).

---

## 6. The Supabase adapter (`@mosto-cms/adapter-supabase`)

A ready-made `RecordAdapter` for Supabase: record collections on the host's **own tables**
(no CMS tables, no migration), with the host's row-level security (RLS) as the gate. Full
reference: [`packages/adapter-supabase/README.md`](../packages/adapter-supabase/README.md).

### 6.1 What the host provides

```ts
// lib/cms-records.ts in the shop's app (section 1): table and column names live here only.
import { createSupabaseRecordAdapter } from '@mosto-cms/adapter-supabase';
import schema from '../mosto-cms.schema.json';
import { userSupabase, shopOf } from './supabase';     // the shop's own helpers

export const shopRecordAdapter = createSupabaseRecordAdapter({
  schema,                                               // every mapping is checked against it at start-up
  client: () => userSupabase(),                         // the SIGNED-IN person's client, on every call
  collections: {
    products: {
      table: 'products',
      revision: 'updated_at',                           // NOT NULL, moved by a trigger on every update
      scope: async (ctx) => ({ shop_id: await shopOf(ctx.principal.id) }),  // always filtered and inserted
      columns: { 'en.name': 'name_en', 'it.name': 'name_it', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
      search: ['name_en', 'name_it', 'description'],
      defaults: { state: 'draft' },
    },
    suppliers: { table: 'suppliers', scope: async (ctx) => ({ shop_id: await shopOf(ctx.principal.id) }) },
  },
});
```

1. **The schema** (what is editable, section 1.1) and **the mapping** (where it lives): one
   entry per record collection, with `table`, `id` (default `id`), `revision` (default
   `updated_at`), `scope`, `columns` (field path → column, identity by default), `search`,
   `relations`, `defaults`, `status`, `select`, `count`, `rights`. Names must be plain column
   names. A record collection with no mapping, an unknown field, a field with no column, or a
   `status` that disagrees with the schema fails when the adapter is created.
2. **The user's own client.** `client(ctx)` runs on every call and returns the Supabase client
   of the person making the request (anon or publishable key plus their session). Never a
   service-role client: the adapter refuses one built with a `service_role` JWT or an
   `sb_secret_` key, before any query.
3. **RLS policies** on the tables: they decide, row by row, who reads, inserts, updates and
   deletes. The schema's `roles` only hide what a role never does.
4. **A revision column** that changes on every update (`updated_at` with a trigger).

### 6.2 The zero-row rule

With RLS, an `UPDATE` or `DELETE` that the person may not do returns **no error and no rows**.
The adapter writes with `WHERE id = $id AND <scope> [AND revision = $baseRevision]`, asks for
the written rows, and when there are none reads the row back with the same client and scope:

| Read back | Answer |
|---|---|
| no row (no such id, a malformed id, outside the scope, or hidden by RLS) | `not_found` |
| the row, at another revision than `baseRevision` | `conflict` |
| the row, at `baseRevision` (or no `baseRevision` sent) | `forbidden` |

An RLS refusal that Postgres reports as an error (an `INSERT`, or an update whose new row fails
`WITH CHECK`) is `forbidden` as well. A write is reported as saved only when a row came back.

### 6.3 Search, filters and pages

- Search: ILIKE "contains" over the mapping's `search` columns (text columns), `%`, `_` and
  `\` escaped. Filters: `eq` (`null` = `is null`), `in`, `gte`, `lte`, `range`, on mapped
  columns only. User values are quoted or passed verbatim, never spliced into the filter syntax.
- Pages: a keyset cursor (the sort values and id of the last row, Postgres' default null
  order), stable while rows are added or removed; refused under another sort; an offset
  cursor only when sort values are too long for a cursor. `total`, when asked, uses
  `count: 'exact'` by default (fine for thousands of rows; set `count: 'estimated'` or `false`
  on large tables).

### 6.4 Photos: the `gallery` mapping

Map each `gallery` field to a child table and a Storage bucket; both are reached with the same
signed-in user's client, so the table's RLS and the bucket's storage policies decide:

```ts
products: {
  table: 'products',
  // …
  gallery: {
    photos: {
      table: 'product_photos',   // one row per photo
      id: 'id',                  // default "id"
      foreignKey: 'product_id',  // the parent record's id
      file: 'storage_path',      // object path in the bucket
      order: 'position',         // integer, 0 = the cover
      alt: 'alt',                // optional: without it descriptions are `unsupported`
      bucket: 'product-photos',
      folder: (id) => `${id}/`,  // default `<record id>/`
      url: (path) => `https://cdn.example.com/${path}`, // default: the bucket's public URL
      maxItems: 30,              // optional hard cap, checked again by the adapter
    },
  },
},
```

- Upload: the parent record must be visible to the caller (else `not_found`), then the object
  `<folder><uuid>.<ext>` is stored, then the row is inserted at `max(order) + 1`. A refused row
  deletes the object again.
- Remove: the object first, then the row (a storage policy that checks the parent row keeps
  working; a refused row after that is `partial_failure`). A row whose file is already missing
  can still be removed.
- Reorder: one UPDATE per photo that moves (PostgREST cannot set different values on several
  rows in one request without a database function). **Not atomic**: if a step fails the adapter
  puts back the positions it already changed; if that fails too, `partial_failure`. A unique
  `(parent, position)` constraint is not supported (make it deferrable or drop it).
- Clear (before `deleteEntry` removes a record): every object listed by a row plus every
  object in the record's folder, then the rows. With a storage select policy stricter than the
  row policy, objects you cannot list are only found through their rows.
- The core checks type, size and count before any of this; on Vercel keep `maxBytes` at or
  under about 3.3 MB (the request body limit is 4.5 MB and the file travels in base64).

### 6.5 Testing your setup

`@mosto-cms/adapter-supabase/testing` has an in-memory fake of a Supabase client (it parses
the PostgREST query grammar and mimics RLS, plus Storage buckets with storage policies) and
`fakeContractSetup()` / `fakeMediaContractSetup()` for `runRecordAdapterContract` /
`runMediaAdapterContract`. The fake is not PostgREST: before going live, run the package's
`test/integration.test.ts` against a test project prepared with `test/integration.sql` (two
test users, no service key).

---

## 7. Roles, row rights and bulk changes

### 7.1 Who may do what

Three layers, in this order, each one narrower:

1. **The host decides who the caller is.** Its `auth.resolvePrincipal(request)` (see
   [`auth.md`](auth.md)) returns the person and the host's own role names, for example
   `roles: ["manager"]` for an owner or `roles: ["agent"]` for someone who manages only their
   own listings. A connector key or the CMS's own editor login has no roles.
2. **The core applies the schema's `roles`** (`read`, `write`, `delete`, each a list of role
   names; a missing list means no restriction) BEFORE any adapter call: a collection the
   caller may not read is not even listed, a write or delete the role does not allow is
   `forbidden` (`details.reason: "role"`). AI callers never delete.
3. **The store decides row by row** (row-level security): an agent may change only rows
   assigned to them. A refused write is `forbidden` / `conflict` / `not_found`, never saved.

| Caller | Collection with `roles: { read: [manager, agent], write: [manager, agent], delete: [manager] }` |
|---|---|
| host session, `roles: ["manager"]` | reads, writes, deletes (the store decides each row) |
| host session, `roles: ["agent"]` | reads, writes (the store keeps them to their rows), no delete |
| signed-in with no role, connector key | not listed, every operation `forbidden` |
| AI on behalf of a manager | reads, writes with `baseRevision`, never deletes |
| signed out | `unauthorized` at the transport, before the core |

### 7.2 Row rights in the UI (`rowRights`)

With `"rowRights": true`, `queryEntries` / `getEntry` called with `withPermissions: true`
return each entry's `can: { update, remove }`, from the adapter's `permissions` hook (one call
per page) narrowed by the collection rights. The admin locks rows the person may not change
(a lock, no checkbox, a read-only form). Without `rowRights`, every entry shows the collection
rights and the store decides on save; no extra call. If the hook fails, the list falls back to
the collection rights (logged): rights are a hint, never the gate.

### 7.3 Bulk changes (`bulk`, `updateEntries`, `deleteEntries`)

```jsonc
"bulk": {
  "status": true,                                          // put online / take offline
  "fields": [
    { "field": "state", "values": ["retired"] },           // a select, only these values
    { "field": "supplier" }                                // a relation: reassign
  ],
  "delete": true                                           // still needs the delete role
}
```

`"delete"` may also be a list of host roles, e.g. `"delete": ["manager"]` with
`"roles": { "delete": ["manager", "agent"] }`: agents delete one entry at a time (their own,
as the store allows), only managers delete a selection. Others get `forbidden` (reason `role`)
and `capabilities.bulkDelete: false`, so the admin shows no bulk Delete for them.

```ts
await cms.updateEntries({
  collection: 'products',
  items: [{ id: 'p1', baseRevision: '2026-03-01T10:00:00.123456+00:00' }, { id: 'p2', baseRevision: '…' }],
  values: { state: 'retired' },
});
// → { results: [{ id: 'p1', ok: true, revision: '…' }, { id: 'p2', ok: false, code: 'forbidden', message: '…' }],
//     succeeded: 1, failed: 1 }
```

- Only declared bulk fields and values; checked once, before any write.
- **Per entry, never atomic**: each item is written on its own with its own `baseRevision`, so
  one stale or refused entry never blocks the others, and nothing is rolled back.
- Each result is what the single operation would answer: `ok`, `conflict` (it moved since it
  was read), `forbidden` (the store refused it), `not_found`, `validation_failed` with the
  field (a store constraint). A lost session stops the batch (`unauthorized` for the rest).
- At most **50 items** per call (`too_large`); clients send larger selections in batches.
- One `revalidate({ op: 'updateEntries' | 'deleteEntries', collection, ids })` per call, with
  the ids that were written.
- AI: `deleteEntries` is always refused; `updateEntries` needs `onBehalfOf` and a
  `baseRevision` per item.

### 7.4 The preview link (`preview`)

`"preview": { "url": "/shop/{id}" }` gives every entry a link to its page on the site (`{id}`
and `{<field path>}` are replaced, URL-encoded). The admin shows it for online entries only.

---

## 8. Record history

A record collection has no git history: a wrong edit, a bulk change or an AI change is live at
once. The record history answers "who changed what, when, and what was there before", one
entry per successful write, and lets a person copy an earlier value back (the admin's **Use
this value**, then Save: never a silent revert).

### 8.1 What is recorded

After **every successful write** the adapter stores one entry; a refused write (`forbidden`,
`conflict`, `not_found`, `validation_failed`, AI delete) stores **nothing**.

| `op` | When | Values |
|---|---|---|
| `create` | `createEntry` | `after` = the fields given, as the store saved them |
| `update` | `updateEntry`, each written item of `updateEntries` | ONLY the fields whose value changed, `before` and `after` |
| `delete` | `deleteEntry`, each deleted item of `deleteEntries` | `before` = the row's fields, `after` none |
| `media_upload`, `media_reorder`, `media_alt`, `media_remove` | photo actions | a summary: photo ids, the description before/after, the order before/after. Never file bytes or paths |

Every entry carries: the date, the actor (`id`, the e-mail or name **at the time**, `ai: true`
for an AI write with `onBehalfOf` = the person it acted for: the core refuses AI writes
without it), the record's `revision` after the write (photo actions do not move it), and the
`batchId` shared by every entry of one bulk call (the admin says "changed together with N
other records").

- **`redact`**: field paths whose values are never stored. The entry still names the field
  ("changed"), with `redacted: true` and no values.
- **Long strings** are cut at 2,000 characters (`maxStringLength`) and marked `truncated: true`:
  shown, never restorable with "Use this value".
- Before snapshots cost **one extra read per write** (one `in()` read per bulk call), never one
  per field.

### 8.2 Who passes what: `ctx.audit`

The core gives the adapter, on every write call, `ctx.audit`:

```ts
type WriteAudit = {
  actor: 'human' | 'ai';
  actorId: string;        // the principal id
  actorLabel: string;     // e-mail, else name, else id, at the time of the write
  via: 'host-session' | 'editor-session' | 'key';
  onBehalfOf?: string;    // always set for AI writes
  batchId?: string;       // the same for every item of one updateEntries / deleteEntries call
  batchIds?: string[];    // every id of that call (read all "before" rows at once)
};
```

and `ctx.warn(code)`. `auditOf(ctx)` (core) returns `ctx.audit`, or builds it from
`ctx.principal` when the adapter is called directly. The shared helpers `historyDiff`,
`mediaHistoryDiff`, `historyChanges`, `readMediaHistory` and `storedHistoryValue` apply the
rules above (only changed fields, redact markers `{ "$redacted": true }`, cut strings
`{ "$truncated": true, "value", "length" }`), so every store behaves the same.

### 8.3 The failure policy: `history_failed`

The entry is written AFTER the write succeeded. If storing it fails, the write is **not
undone** and **not reported as failed** (it happened): the operation's result carries
`warnings: ["history_failed"]` (on each item of a bulk call, and in the call's `warnings`), and
the adapter logs the raw error (`onError` for the Supabase adapter, op `historyWrite`).
Clients may show it ("Saved, but the history could not be recorded"); monitor it on the
server.

### 8.4 Reading it: `entryHistory`

```ts
await cms.entryHistory({ collection: 'products', id: 'p-1', limit: 50, cursor });
// { entries: RecordHistoryEntry[] (newest first), next?: string }

type RecordHistoryEntry = {
  id?: string;
  date: string;                                   // ISO 8601
  op: 'create' | 'update' | 'delete' | 'media_upload' | 'media_reorder' | 'media_alt' | 'media_remove';
  actor: { id?, email?, name?, label?, via?, ai?: boolean, onBehalfOf? };
  revision?: string;
  changes?: Array<{ path; before; after; truncated?: true; redacted?: true }>;  // field ops
  media?: { field; ids; alt?: { before, after }; order?: { before, after } }; // photo ops
  batchId?: string;
  batchSize?: number;                             // records of that bulk call the caller can see
};
```

`mosto-cms/2` only. `limit` 1-100 (default 50); `cursor` = the `next` of the previous page.
The caller needs the collection's **read** role and must be able to read the entry (the core
asks the adapter's `get` first: an entry the store hides is `not_found`), so a row someone may
read but not change still shows its history. The store's own rules on the history decide the
rest (the Supabase example lets managers read every row of their scope). The fence applies:
changes to undeclared fields and photo actions on undeclared galleries are dropped.
`unsupported` when the adapter keeps no history (`describe` → `capabilities.history: false`,
also per collection with `hasHistory(c)`).

### 8.5 For adapter authors

`history(c, id, ctx & { limit, cursor? })` returns `RecordHistoryEntry[]` or
`{ entries, next? }`; `hasHistory?(c)` says which collections keep one. Write the entry with
the caller's own identity, after the write, never on a refusal; call `ctx.warn('history_failed')`
when it cannot be stored. Test it with the history contract:

```ts
import { describe, it } from 'vitest';
import { runRecordHistoryContract } from '@mosto-cms/core/testing';

runRecordHistoryContract(
  // The media contract fixture (items + photos, same access rule) plus `fixture.history`:
  // build your adapter with that history configuration (redact ['stock'], strings cut at 200).
  async (fixture) => ({ adapter: myAdapter(fixture), failNextHistory: () => failNextInsert() }),
  { describe, it },
);
```

`createMemoryRecordAdapter` keeps a history by default (`history: { redact?, maxStringLength?,
seed? }`, or `false`; `failNextHistory()` and `historyOf()` for tests). The Supabase adapter's
`history` option and a generic SQL table with row-level security:
[`packages/adapter-supabase/README.md`](../packages/adapter-supabase/README.md#record-history)
and [`docs/sql/record-history.sql`](sql/record-history.sql).

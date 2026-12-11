# @mosto-cms/adapter-supabase

Supabase storage for the record collections of [Mosto CMS](https://github.com/mosto-cms/mosto-cms)
(`storage: "records"`, protocol `mosto-cms/2`). Editors work on **your own tables**: no CMS
tables, no migration. Every call runs with **the signed-in person's own Supabase client**, so
your row-level security (RLS) policies decide what each person may read and change, row by row,
exactly as in the rest of your app.

> Status: alpha. Read [`docs/records.md`](../../docs/records.md) first (section 6 covers this
> adapter). Verified against the core's adapter contract on an in-memory fake of PostgREST in
> CI, and checked by hand on a real Supabase project with row-level security before
> `0.1.0-alpha.5` (zero-row updates and deletes, revisions on `timestamptz`, quoting in `or()`
> and `in.()`, keyset pages with nulls, the service-key guard). Photos (`gallery` mappings) were
> checked the same way on a real project's child table and Storage bucket (upload, compensation,
> reorder, descriptions, file-first deletes, a second user refused). Row rights (`rpc` + `rule`),
> bulk changes and the `history` option were checked on a real project before `0.1.0-alpha.6`
> (an adapted `docs/sql/record-history.sql`: insert-only policies, the `jsonb` scope filter, keyset
> pages on `timestamptz`, a second user refused). `test/integration.test.ts` runs
> the full contract against a test project of your own; it is not part of CI.

```ts
// lib/cms-records.ts, in YOUR app (table and column names live here, never in the schema)
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { CmsError } from '@mosto-cms/core';
import { createSupabaseRecordAdapter } from '@mosto-cms/adapter-supabase';
import schema from '../mosto-cms.schema.json';

export const shopRecordAdapter = createSupabaseRecordAdapter({
  schema,
  // Called on every call: the SIGNED-IN USER'S client (anon/publishable key + their session).
  client: async () => {
    const store = await cookies();
    return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      cookies: { getAll: () => store.getAll(), setAll: () => {} },
    });
  },
  collections: {
    products: {
      table: 'products',
      id: 'id',
      revision: 'updated_at',
      // Always filtered with, always inserted with: the caller's own shop.
      scope: async (ctx) => {
        const shopId = await shopOf(ctx.principal.id);
        if (!shopId) throw new CmsError('forbidden', 'no shop for this account');
        return { shop_id: shopId };
      },
      columns: { 'en.name': 'name_en', 'it.name': 'name_it', launchedOn: 'launched_on', supplier: 'supplier_id', updatedAt: 'updated_at' },
      search: ['name_en', 'name_it', 'description'],
      defaults: { state: 'draft' },
    },
    suppliers: { table: 'suppliers', scope: async (ctx) => ({ shop_id: await shopOf(ctx.principal.id) }) },
  },
});
```

Then `defineMostoCms({ schema, records: { adapter: shopRecordAdapter, revalidate } })` (see
`@mosto-cms/next`).

## The rule: the user's own client, never a service key

- `client(ctx)` runs on **every** call and must return the client of the person making the
  request (in Next.js: `createServerClient` of `@supabase/ssr` with the request's cookies; or
  `createClient(url, anonKey)` with the user's access token). RLS then applies.
- **Never pass a service-role client** (a `service_role` JWT or an `sb_secret_…` key): it
  bypasses RLS, so every editor could change every row. The adapter refuses such a client on
  every call, before any query, when it can tell from the client's key or headers
  (`internal`, reason `service_role_client`). Detection is best effort: the rule is yours.
- Your RLS policies are the real gate. The schema's `roles` block and the `rights` hook only
  shape the editor UI.
- Calls made with a connector key (`ctx.principal.via === 'key'`, e.g. an AI client) carry no
  user session. Until delegated user keys exist, have `client(ctx)` refuse them
  (`throw new CmsError('forbidden', …)`) rather than return an anonymous or privileged client.

## Mapping reference

One entry per record collection of the schema, keyed by collection key. Every name must be a
plain column name (letters, digits, `_`): names are never quoted, so anything else is refused
when the adapter is created, as are unknown fields, fields without a column and record
collections without a mapping.

| Option | Default | What it does |
|---|---|---|
| `table` | (required) | Table (or auto-updatable view). |
| `id` | `"id"` | Primary key column. Ids are strings in the protocol (numbers are stringified). |
| `revision` | `"updated_at"` | Column sent back as `baseRevision`. It MUST change on every update and be `NOT NULL`: an `updated_at` with a default and an update trigger (below). |
| `scope(ctx)` | none | `{ column: value }` added to every read and write filter and to every insert. Throw a `CmsError` to refuse the caller. A write that would change a scope column to another value is `forbidden`. |
| `columns` | identity | Field path → column. A path that is not a column name (`en.name`) needs one. Read-only fields may map onto the id or revision column. |
| `search` | the columns of `list.search` | Columns matched by the search box (ILIKE "contains", any column). Text columns only (Postgres has no ILIKE on enums or numbers). |
| `relations` | none | `{ [relationField]: { table, id?, label, scope? } }` for a relation target that has no mapping of its own: a read-only mapping (picker queries, labels through `getEntry`). Its schema collection may declare only the label field. |
| `defaults` | none | Column values of a new row (object or `(ctx) => object`). The editor's values win over defaults, the scope wins over both. |
| `status` | none | `{ column, published?, draft? }`: a check that the schema's `status` block lands on this column (and values). A mismatch fails at creation. |
| `select` | every field | Field paths read by `query` (sort fields are always read); `get` reads every field. |
| `count` | `"exact"` | How `withTotal` counts: `"exact"` (fine up to tens of thousands of rows), `"planned"` / `"estimated"` (Postgres estimates), `false` (never). |
| `rights` | none | Per-row `{ update, remove }` for the UI (locked rows), asked once per page when the schema has `rowRights: true`: a rule `(row, ctx) => rights`, or `{ rpc?, args?, rule?, fields? }` (a database probe, a rule, or both). See "Row rights" below. Without any `rights` hook the adapter has no `permissions` method: every readable row looks editable and the database decides on save. |
| `gallery` | none | Photos: `{ [galleryField]: GalleryMapping }`, see [Photos](#photos-gallery-fields). Every `gallery` field of the schema needs one. |

Other options: `onError(error, info)` (server-side log of the raw database error; default
`console.error`), `name`.

A revision trigger, if your table has none:

```sql
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := clock_timestamp(); return new; end $$;
create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();
```

## Row rights

The admin locks the rows a person may not change (a lock, no checkbox, a read-only form) when
the schema says `"rowRights": true` and the mapping has a `rights` hook. It is a hint for the
UI: RLS still decides every write, and a refused write is `forbidden` whatever the hint said.
The core asks ONCE per page; each strategy below costs at most one request per page, never
one per row. No service key is ever needed: every request runs with the user's own client.

**1. A rule on the row** (no extra request when the page already holds the values):

```ts
rights: (row, ctx) => {
  const mine = ctx.principal.roles.includes('manager') || row.values.seller === ctx.principal.id;
  return { update: mine, remove: mine };
},
```

`row.values` are the entry's values by field path. The rule must say what your RLS says. When
the mapping's `select` leaves fields out of the list, the adapter reads the page's rows once
more by id (one request), unless you say which fields the rule reads:
`rights: { rule: (row, _answer, ctx) => …, fields: ['seller'] }` (no re-read when the list
holds them).

**2. A database probe without a rule** (the database answers, exactly): a SQL function YOU
define, exposed by PostgREST (`rpc`), called with the page's ids, returning the ids the user may
change (`setof <id type>` or an array) or rows `{ id, update?, remove? }` (a missing flag counts
as true). Write it `security invoker`, or `security definer` reading `auth.uid()`, with the
same condition as your policies:

```sql
create or replace function public.editable_products(ids uuid[])
returns setof uuid language sql stable as $$
  select p.id from public.products p
  where p.id = any (ids) and public.can_edit_product(p.id)   -- your helper, the same one your RLS uses
$$;
grant execute on function public.editable_products (uuid[]) to authenticated;
```

```ts
rights: { rpc: 'editable_products' },                 // args default to { ids }
rights: { rpc: 'editable_products', args: (ids) => ({ ids }) },
```

**3. A probe plus a rule** (no new SQL when a helper exists): ONE `rpc` per page whose answer
goes to the rule with each row, e.g. a function that already returns the caller's own profile
id for the scope:

```ts
rights: {
  rpc: 'current_seller_id',                           // an existing helper: (target_shop_id uuid) returns uuid
  args: async (_ids, ctx) => ({ target_shop_id: await shopOf(ctx) }),
  rule: (row, mySellerId, ctx) => {
    const mine = ctx.principal.roles.includes('manager') || (mySellerId != null && row.values.seller === mySellerId);
    return { update: mine, remove: mine };
  },
  fields: ['seller'],                                 // the rule reads only this: no re-read of the page
},
```

Cost per page: the page itself, plus the one `rpc` (side by side with a re-read only when the
list does not hold the rule's `fields`).

The probe and the re-read (if any) run side by side. A probe that fails (a missing function,
an odd answer) is logged with `onError`; the list then shows the collection's rights and RLS
decides on save. The roles in `ctx.principal.roles` are the ones your `resolvePrincipal`
returned: let the rule trust them only for what RLS also allows.

## Bulk changes

`updateEntries` / `deleteEntries` (schema `bulk` block, see docs/records.md section 7) need
nothing more from the mapping: the core calls `update` / `remove` once per entry, each with its
own `baseRevision`, so every entry gets the zero-row rule below and its own answer (`ok`,
`conflict`, `forbidden`, `not_found`, `validation_failed`). Never atomic: entries written before
a refusal stay written. At most 50 entries per call, one request (plus one read-back when it
changed nothing) per entry.

## Photos (`gallery` fields)

A `gallery` field's photos live in a **child table** (one row per photo) and a **Storage
bucket** (the files). Both are reached with the same signed-in user's client: the table's RLS
and the bucket's storage policies decide, never a service key.

```ts
products: {
  table: 'products',
  // …
  gallery: {
    photos: {
      table: 'product_photos',  // child table
      id: 'id',                 // its primary key (default "id")
      foreignKey: 'product_id', // the parent record's id
      file: 'storage_path',     // object path in the bucket
      order: 'position',        // integer: 0 = the cover
      alt: 'alt',               // optional: the description column
      bucket: 'product-photos',
      folder: (id) => `${id}/`, // optional, default `<record id>/`
      url: (path) => `…`,       // optional, default: the bucket's public URL (getPublicUrl)
      maxItems: 30,             // optional hard cap (the schema's maxItems is checked first by the core)
      clearFolder: true,        // optional: clear() also deletes unlisted files in the folder
    },
  },
},
```

| Option | Default | What it does |
|---|---|---|
| `table`, `foreignKey`, `file`, `order`, `bucket` | (required) | Child table, the column pointing at the record, the object path, the order, the bucket. |
| `id` | `"id"` | The child table's primary key: the photo id in the protocol. |
| `alt` | none | Description column. Without it, `updateRecordMedia` (and an upload with a description) is `unsupported`. |
| `folder(recordId, ctx)` | `` `${recordId}/` `` | Folder of a record's files (a record id with `/`, `\` or `..` is refused by the default). Object names are `<folder><random uuid>.<ext>`, the extension from the checked content type, never the uploader's file name. |
| `url(path)` | `getPublicUrl` | Address of a file. Private buckets need your own signed-URL function here. |
| `maxItems` | none | A second, adapter-side limit of photos per record. |
| `clearFolder` | `true` | Before a record is deleted, also delete files in its folder that no row lists. |

**The order of steps is the contract:**

- **Upload**: the parent record must be visible to the caller (else `not_found`, before any
  storage call); the file is stored first, then its row is inserted at `max(order) + 1`. If the
  row is refused (RLS, a constraint), the file is **deleted again**; if that cleanup fails too,
  the answer is `partial_failure`, never success.
- **Remove: the file FIRST, then the row.** Storage policies usually check the parent record
  (`<record id>/…`), and a file whose row is gone can no longer be found. If the row delete then
  fails, the answer is `partial_failure` (the file is gone, the photo is still listed): never
  success. A refusal by the storage policy (nothing deleted while the file is visible) is
  `forbidden`, with nothing changed. A row whose file is already missing can still be removed.
- **Reorder**: every photo id exactly once (a foreign or missing id is `conflict`). One `UPDATE`
  per photo that moves: PostgREST cannot set different values on several rows in one request
  without a database function, so **it is not atomic**. If a step fails, the positions already
  changed are put back; if that fails too, `partial_failure`. After it, positions are 0…n-1 (no
  gaps, no duplicates). A unique `(record, position)` constraint is not supported unless it is
  deferrable.
- **Clear** (the core calls it before `deleteEntry` deletes a record): files listed by rows plus
  files in the folder, then the rows. Nothing removable while files exist → `forbidden`; files
  deleted but the record then refused → `partial_failure` from the core.
- Zero rows is never success here either: an alt update that changes no row is `forbidden` when
  the photo is visible, `not_found` when not. Malformed ids (`22P02`) are `not_found`.

**Request size (Vercel).** The file travels as base64 inside the JSON request (+33%). Vercel
functions refuse request bodies over **4.5 MB**, so keep the gallery's `maxBytes` at or under
about 3.3 MB (the default is 3,000,000 bytes). The admin compresses photos in the browser
before sending (2000 px, WebP/JPEG at 0.82, aiming at 2.5 MB at most).

## Record history

One row per successful write in an append-only table of YOUR database, inserted with the same
signed-in user's client as the write (never a service key), so its row-level security decides
who may write and read history. A generic table with policies to adapt:
[`docs/sql/record-history.sql`](../../docs/sql/record-history.sql).

```ts
createSupabaseRecordAdapter({
  schema, client, collections,
  history: {
    table: 'mosto_cms_record_history',
    // columns: { … },           // only if your names differ (defaults below)
    // scope: (ctx) => ({ … }),  // default: each collection's own scope; false: none
    redact: ['phone'],           // field paths never stored (adapter-wide: where the field exists)
    limit: 50,                   // rows per page at most (1-100)
    maxStringLength: 2000,       // strings longer than this are cut and marked
  },
});
// per collection: collections.products.history = { redact: ['internalNote'] } (merged), or false.
```

| Column option | Default column | Type | Notes |
|---|---|---|---|
| `id` | `id` | uuid, default `gen_random_uuid()` | used to page |
| `collection` | `collection` | text | |
| `recordId` | `record_id` | text | |
| `op` | `op` | text | `create`, `update`, `delete`, `media_upload`, `media_reorder`, `media_alt`, `media_remove` |
| `actor` | `actor` | text | `human` or `ai` |
| `actorId` | `actor_id` | text | the principal id (the Supabase user id with a host session) |
| `actorLabel` | `actor_label` | text | e-mail or name at the time (may be `null`: not stored) |
| `onBehalfOf` | `on_behalf_of` | text | set for AI writes |
| `batchId` | `batch_id` | uuid | one bulk call (may be `null`) |
| `changedFields` | `changed_fields` | text[] | (may be `null`) |
| `before`, `after` | `before`, `after` | jsonb | `{ "<field path>": value }` of the changed fields only |
| `revision` | `revision` | text | the record's revision after the write (may be `null`) |
| `scope` | `scope` | jsonb | e.g. `{ "account_id": "…" }` (may be `null`: no scope stored or filtered) |
| `createdAt` | `created_at` | timestamptz, default `now()` | used to page |

- **What is stored**: create: the fields given (as saved); update: only the fields that
  changed, before and after; delete: the row before; photo actions: photo ids, the description
  before/after, the order before/after (never paths or bytes). `redact` fields are named with
  `{ "$redacted": true }`; long strings become `{ "$truncated": true, "value", "length" }`.
  `redact` also hides those fields in rows stored before it was set.
- **Cost**: the update or delete reads the row once before writing (the update itself returns
  the new values); a bulk call reads all its rows once (one `in()` request); a description
  change reads the gallery once; then one `INSERT` per entry, without `select` (an insert policy
  is enough). Reading a page: one request, plus one for the size of the bulk changes on it.
- **A refused write stores nothing.** The row is inserted only after the write succeeded.
- **Failure policy**: if the insert fails (policy, constraint, network), the write is **not**
  undone and **not** reported as failed: the result carries `warnings: ['history_failed']`
  and `onError` gets the raw error with `{ op: 'historyWrite', collection }` and no `returned`
  code (a warning). Watch for it in your logs.
- **Reading**: `entryHistory` reads `where collection = … and record_id = … [and scope = …]`,
  newest first (`created_at desc, id desc`), keyset cursor. Rows your select policy hides are
  simply not shown.
- **Permissions to write in your policies**: insert only when `actor_id = auth.uid()` and the
  user may write that record (for `delete` the record is gone: check the scope instead);
  select for managers of the scope and for users who may read the record; no update, no delete
  policy (append-only); nothing for `anon`. Retention and personal data: see the SQL file.

## What it guarantees

- **Zero rows is never "saved".** With RLS, an `UPDATE` or `DELETE` on a row the person may not
  change returns no error and no rows. The adapter updates with
  `WHERE id = $id AND <scope> [AND revision = $baseRevision]` and asks for the written rows; on
  zero rows it reads the row back with the same client and scope:
  not visible (or no such id, or a malformed id) → `not_found`; visible but at another
  revision than `baseRevision` → `conflict`; visible at that revision → `forbidden`.
  An RLS refusal that Postgres reports as an error (an `INSERT`, or an update's new row failing
  `WITH CHECK`) is `forbidden` too.
- **No injection.** Column names come only from the checked mapping. User input (search text,
  filter values, cursor values) only lands in value positions: verbatim in `column=op.value`
  filters, double-quoted with `\` and `"` escaped inside `or=(…)` trees and `in.(…)` lists.
  In a search, `%`, `_` and `\` are escaped; a typed `*` matches any one character (PostgREST
  has no escape for it).
- **Stable pages.** The cursor is a keyset: the sort values and id of the last row (Postgres'
  default null order: nulls last ascending, first descending). Rows added or removed before
  the cursor never repeat or skip a row. A cursor names fields, not columns, and is refused
  under another sort. If the sort values are too long for a cursor (over about 2,000
  characters), it falls back to an offset. `total` (when asked) is the rows before the cursor
  plus the matching rows after it.
- **Typed values.** numbers as JSON numbers, booleans, dates as `YYYY-MM-DD` (or the
  timestamp as PostgREST returns it with `time`), relations as id strings, lists as arrays.
- **No database text leaks.** Postgres and PostgREST errors become the core's codes
  (`forbidden`, `conflict`, `not_found`, `validation_failed` with the field when a unique,
  foreign-key or not-null error names a mapped column, `bad_request`, `unauthorized`,
  `internal`) with generic messages; the raw error goes to `onError`. A unique constraint
  becomes an issue with code `unique` on the first mapped column of the key, so a composite
  key led by a scope column (`account_id, slug`) still points at the field (`slug`).
  Supabase hides the key columns of unique and foreign-key errors, so they are read from the
  constraint name (Postgres' default `<table>_<columns>_key` / `_fkey`); with a custom
  constraint name that names no mapped column, the answer is a plain `conflict` (unique) or
  `bad_request` (foreign key).

## Testing

```ts
import { describe, it } from 'vitest';
import { runMediaAdapterContract, runRecordAdapterContract, runRecordHistoryContract } from '@mosto-cms/core/testing';
import { fakeContractSetup, fakeHistoryContractSetup, fakeMediaContractSetup } from '@mosto-cms/adapter-supabase/testing';

runRecordAdapterContract(fakeContractSetup(), { describe, it });
runMediaAdapterContract(fakeMediaContractSetup(), { describe, it }); // photos (gallery mapping)
runRecordHistoryContract(fakeHistoryContractSetup(), { describe, it }); // record history (history option)
```

`@mosto-cms/adapter-supabase/testing` exports `createFakeSupabase`, an in-memory fake of a
Supabase client that parses the PostgREST query grammar and mimics RLS (silent zero-row
updates, `42501` on inserts) and Storage buckets with storage policies (a refused upload is an
error, a refused remove silently deletes nothing), for your own tests, and the contract setups
above. The fake is not
PostgREST: run `test/integration.test.ts` of this repository against a test project (see the
file header and `test/integration.sql`) before trusting a new setup.

## Not in this version

Private buckets with signed URLs (pass your own `url`), signed direct uploads from the browser
(files go through the protocol request), embedded resources and JSON
columns, per-field database transforms. `@supabase/supabase-js` is an optional peer: the
adapter only needs an object with its builder methods. Node.js 20+ and edge runtimes. MIT.

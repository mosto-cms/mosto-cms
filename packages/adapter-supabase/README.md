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
> and `in.()`, keyset pages with nulls, the service-key guard). `test/integration.test.ts` runs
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
| `rights(row, ctx)` | none | Per-row `{ update, remove }` for the UI (greyed-out rows). Without any `rights` hook the adapter has no `permissions` method: every readable row looks editable and the database decides on save. Provisional. |

Other options: `onError(error, info)` (server-side log of the raw database error; default
`console.error`), `name`.

A revision trigger, if your table has none:

```sql
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := clock_timestamp(); return new; end $$;
create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();
```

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
import { runRecordAdapterContract } from '@mosto-cms/core/testing';
import { fakeContractSetup, createFakeSupabase } from '@mosto-cms/adapter-supabase/testing';

runRecordAdapterContract(fakeContractSetup(), { describe, it });
```

`@mosto-cms/adapter-supabase/testing` exports `createFakeSupabase`, an in-memory fake of a
Supabase client that parses the PostgREST query grammar and mimics RLS (silent zero-row
updates, `42501` on inserts) for your own tests, and the contract setup above. The fake is not
PostgREST: run `test/integration.test.ts` of this repository against a test project (see the
file header and `test/integration.sql`) before trusting a new setup.

## Not in this version

Media (Supabase Storage), record history (an audit table), embedded resources and JSON
columns, per-field database transforms. `@supabase/supabase-js` is an optional peer: the
adapter only needs an object with its builder methods. Node.js 20+ and edge runtimes. MIT.

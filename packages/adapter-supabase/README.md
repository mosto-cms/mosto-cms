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
| `rights` | none | Per-row `{ update, remove }` for the UI (locked rows), asked once per page when the schema has `rowRights: true`: a rule `(row, ctx) => rights`, or `{ rpc?, args?, rule?, fields? }` (a database probe, a rule, or both). See "Row rights" below. Without any `rights` hook the adapter has no `permissions` method: every readable row looks editable and the database decides on save. |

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

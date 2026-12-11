-- Record history for Mosto CMS record collections (@mosto-cms/adapter-supabase, `history` option).
--
-- A GENERIC EXAMPLE to adapt, not a migration to run as is. Every name below that starts with
-- `example_` (tables, helper functions, roles) is FAKE: replace the two helper functions with
-- your own rules, the ones your record tables already use. Run it in a migration of YOUR app,
-- reviewed like any other change to your database.
--
-- What it gives you:
--   * one append-only table, `mosto_cms_record_history`: one row per successful write (create,
--     update, delete, photo actions), written by the adapter with the SIGNED-IN USER'S OWN
--     client (never a service key), so these policies decide;
--   * row-level security ON, with: insert only for a user who may write that record (and only
--     as themselves); select for managers of the scope and for users who may read the record;
--     NO update policy and NO delete policy (append-only); nothing for `anon`.
--
-- The adapter's default column names are the ones below (map other names with
-- `history.columns`). It reads with:
--   select … where collection = $1 and record_id = $2 [and scope = $3]
--   order by created_at desc, id desc limit n+1         (keyset cursor on created_at, id)
-- and, for the size of bulk changes on a page: select record_id, batch_id where batch_id in (…).
--
-- Personal data and retention (read before you deploy):
--   * `actor_label` holds the e-mail (or name) of the person at the time of the write, and
--     `before` / `after` hold field values, which can be personal data (a phone, a name).
--     Leave such fields out with `history.redact` (the row then says the field changed,
--     without its values). Strings longer than 2,000 characters are cut (`maxStringLength`).
--   * Keep rows only as long as you need them. Users cannot delete history (no delete policy):
--     prune it with a scheduled job that runs on the SERVER with a privileged role, e.g.
--       delete from public.mosto_cms_record_history where created_at < now() - interval '24 months';
--     and, when a person asks to be forgotten, anonymise their rows:
--       update public.mosto_cms_record_history set actor_label = null where actor_id = '<their id>';
--   * Mention the history in your privacy notice (who changed what, kept for N months).

begin;

-- 1. The table -------------------------------------------------------------------------------

create table if not exists public.mosto_cms_record_history (
  id             uuid primary key default gen_random_uuid(),
  collection     text        not null,                 -- the collection key
  record_id      text        not null,                 -- the record id, as text
  op             text        not null check (op in ('create', 'update', 'delete',
                                                    'media_upload', 'media_reorder', 'media_alt', 'media_remove')),
  actor          text        not null check (actor in ('human', 'ai')),
  actor_id       text        not null,                 -- the signed-in user's id (auth.uid())
  actor_label    text,                                 -- e-mail or name at the time (personal data)
  on_behalf_of   text,                                 -- the person an AI acted for
  batch_id       uuid,                                 -- shared by the rows of one bulk change
  changed_fields text[]      not null default '{}',
  before         jsonb,                                -- { "<field path>": value }; null for a create
  after          jsonb,                                -- { "<field path>": value }; null for a delete
  revision       text,                                 -- the record's revision after the write
  scope          jsonb,                                -- e.g. { "account_id": "…" } (the collection's scope)
  created_at     timestamptz not null default now(),
  constraint mosto_cms_record_history_ai_names_a_person check (actor <> 'ai' or on_behalf_of is not null)
);

comment on table public.mosto_cms_record_history is
  'Mosto CMS record history: append-only, one row per successful write. Written with the user''s own session.';

create index if not exists mosto_cms_record_history_record_idx
  on public.mosto_cms_record_history (collection, record_id, created_at desc, id desc);
create index if not exists mosto_cms_record_history_scope_idx
  on public.mosto_cms_record_history (scope, created_at);
create index if not exists mosto_cms_record_history_batch_idx
  on public.mosto_cms_record_history (batch_id) where batch_id is not null;

-- 2. Who may do what (EXAMPLE rules: replace them with yours) ----------------------------------
--
-- The example assumes a fake app with a table `example_items (id uuid, account_id uuid, owner_id
-- uuid, …)` mapped as the collection "items" with `scope: { account_id }`, and memberships in
-- `example_account_members (account_id uuid, user_id uuid, role text)` with roles 'manager'
-- (everything in the account) and 'member' (reads everything, changes only rows they own).

create or replace function public.example_history_is_manager(p_scope jsonb)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.example_account_members m
    where m.user_id = (select auth.uid())
      and m.role = 'manager'
      and m.account_id::text = p_scope ->> 'account_id'
  );
$$;

-- May the signed-in user read this record? (Same rule as the record table's select policy.)
create or replace function public.example_history_may_read(p_collection text, p_record_id text, p_scope jsonb)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select case p_collection
    when 'items' then exists (
      select 1 from public.example_account_members m
      where m.user_id = (select auth.uid())
        and m.account_id::text = p_scope ->> 'account_id'
    )
    else false
  end;
$$;

-- May the signed-in user write this record? (Same rule as the record table's update policy.)
-- The history row is inserted AFTER the write: for a create or an update the record exists;
-- for a delete it is gone, so a delete is allowed to whoever may delete in that scope.
create or replace function public.example_history_may_write(p_collection text, p_record_id text, p_scope jsonb, p_op text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select case p_collection
    when 'items' then
      case when p_op = 'delete' then public.example_history_is_manager(p_scope)
      else exists (
        select 1
        from public.example_items i
        join public.example_account_members m on m.account_id = i.account_id
        where i.id::text = p_record_id
          and i.account_id::text = p_scope ->> 'account_id'
          and m.user_id = (select auth.uid())
          and (m.role = 'manager' or i.owner_id = (select auth.uid()))
      ) end
    else false
  end;
$$;

revoke all on function public.example_history_is_manager(jsonb) from public, anon;
revoke all on function public.example_history_may_read(text, text, jsonb) from public, anon;
revoke all on function public.example_history_may_write(text, text, jsonb, text) from public, anon;
grant execute on function public.example_history_is_manager(jsonb) to authenticated;
grant execute on function public.example_history_may_read(text, text, jsonb) to authenticated;
grant execute on function public.example_history_may_write(text, text, jsonb, text) to authenticated;

-- 3. Row-level security: insert + select only (append-only), nothing for anon ------------------

alter table public.mosto_cms_record_history enable row level security;

revoke all on table public.mosto_cms_record_history from anon, authenticated;
grant select, insert on table public.mosto_cms_record_history to authenticated;

drop policy if exists mosto_cms_record_history_insert on public.mosto_cms_record_history;
create policy mosto_cms_record_history_insert on public.mosto_cms_record_history
  for insert to authenticated
  with check (
    actor_id = (select auth.uid())::text                       -- a row always names its real author
    and public.example_history_may_write(collection, record_id, scope, op)
  );

drop policy if exists mosto_cms_record_history_select on public.mosto_cms_record_history;
create policy mosto_cms_record_history_select on public.mosto_cms_record_history
  for select to authenticated
  using (
    public.example_history_is_manager(scope)
    or public.example_history_may_read(collection, record_id, scope)
  );

-- No update policy and no delete policy: nobody changes or removes history through the API.

commit;

-- 4. Rollback (run only to remove the history entirely; the rows are lost) -------------------
--
-- begin;
--   drop policy if exists mosto_cms_record_history_select on public.mosto_cms_record_history;
--   drop policy if exists mosto_cms_record_history_insert on public.mosto_cms_record_history;
--   drop table if exists public.mosto_cms_record_history;
--   drop function if exists public.example_history_may_write(text, text, jsonb, text);
--   drop function if exists public.example_history_may_read(text, text, jsonb);
--   drop function if exists public.example_history_is_manager(jsonb);
-- commit;
-- Then remove the `history` option from the adapter (writes keep working without it).

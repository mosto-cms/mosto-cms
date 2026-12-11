-- Integration test of @mosto-cms/adapter-supabase against a real Supabase project.
-- Run it ONLY in a test project or a branch: it creates three tables prefixed
-- mosto_cms_contract_ and a reset function any signed-in user of that project may call.
-- Undo with the DROP statements at the end.

create table if not exists public.mosto_cms_contract_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  principal_id text not null,          -- "editor-1" or "contributor-1" (the contract fixture's ids)
  role text not null check (role in ('editor', 'contributor'))
);

create table if not exists public.mosto_cms_contract_people (
  id text primary key,
  shop_id text not null,
  name text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.mosto_cms_contract_items (
  id text primary key default gen_random_uuid()::text,
  shop_id text not null,
  title text not null,
  category text not null,
  price numeric(12, 2),
  stock integer,
  featured boolean,
  released_on date,
  owner text,
  published boolean,
  notes text,
  updated_at timestamptz not null default now()
);

-- The revision: updated_at moves on every update.
create or replace function public.mosto_cms_contract_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists mosto_cms_contract_items_touch on public.mosto_cms_contract_items;
create trigger mosto_cms_contract_items_touch before update on public.mosto_cms_contract_items
  for each row execute function public.mosto_cms_contract_touch();

alter table public.mosto_cms_contract_members enable row level security;
alter table public.mosto_cms_contract_people enable row level security;
alter table public.mosto_cms_contract_items enable row level security;

create policy members_self on public.mosto_cms_contract_members for select to authenticated using (user_id = auth.uid());
create policy people_read on public.mosto_cms_contract_people for select to authenticated using (true);
create policy items_read on public.mosto_cms_contract_items for select to authenticated using (true);

-- The fixture rule: "editor" writes every row; "contributor" only rows whose owner is its principal id.
create or replace function public.mosto_cms_contract_may_write(row_owner text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.mosto_cms_contract_members m
    where m.user_id = auth.uid() and (m.role = 'editor' or (m.role = 'contributor' and m.principal_id = row_owner))
  )
$$;
create policy items_insert on public.mosto_cms_contract_items for insert to authenticated
  with check (public.mosto_cms_contract_may_write(owner));
create policy items_update on public.mosto_cms_contract_items for update to authenticated
  using (public.mosto_cms_contract_may_write(owner)) with check (public.mosto_cms_contract_may_write(owner));
create policy items_delete on public.mosto_cms_contract_items for delete to authenticated
  using (public.mosto_cms_contract_may_write(owner));

-- Reset to the fixture before each case (the test calls it with the rows).
create or replace function public.mosto_cms_contract_reset(items jsonb, people jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.mosto_cms_contract_items where true;
  delete from public.mosto_cms_contract_people where true;
  insert into public.mosto_cms_contract_people (id, shop_id, name)
    select id, shop_id, name from jsonb_populate_recordset(null::public.mosto_cms_contract_people, people);
  insert into public.mosto_cms_contract_items (id, shop_id, title, category, price, stock, featured, released_on, owner, published, notes)
    select id, shop_id, title, category, price, stock, featured, released_on, owner, published, notes
    from jsonb_populate_recordset(null::public.mosto_cms_contract_items, items);
end $$;
revoke all on function public.mosto_cms_contract_reset(jsonb, jsonb) from public, anon;
grant execute on function public.mosto_cms_contract_reset(jsonb, jsonb) to authenticated;

-- Then link two test users (created in Authentication → Users) to the fixture principals:
-- insert into public.mosto_cms_contract_members values
--   ('<editor user uuid>', 'editor-1', 'editor'),
--   ('<contributor user uuid>', 'contributor-1', 'contributor');

-- Undo:
-- drop function if exists public.mosto_cms_contract_reset(jsonb, jsonb);
-- drop table if exists public.mosto_cms_contract_items, public.mosto_cms_contract_people, public.mosto_cms_contract_members;
-- drop function if exists public.mosto_cms_contract_may_write(text);
-- drop function if exists public.mosto_cms_contract_touch();

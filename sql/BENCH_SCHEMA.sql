-- My Component Bench (free version): schema for the NEW, separate Supabase project.
-- Run once in that project's SQL editor. Nothing here touches the Watcher database.
-- Safe to run twice (everything is "if not exists" or replaced).

-- One row per signed-in person: the plan. Only the server (service role) writes it; a person can read their own row.
create table if not exists public.bench_profiles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  plan       text not null default 'free' check (char_length(plan) between 1 and 20),
  created_at timestamptz not null default now()
);

-- Everything a person saves. "kind" is free text, so a new kind needs no migration (the server keeps the list of allowed kinds and caps in config).
create table if not exists public.bench_items (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  kind       text not null check (char_length(kind) between 1 and 40),
  ref        text not null check (char_length(ref) between 1 and 200),
  note       text check (note is null or char_length(note) <= 500),
  data       jsonb check (data is null or pg_column_size(data) <= 4096),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists bench_items_user_kind_live on public.bench_items (user_id, kind) where deleted_at is null;
create index if not exists bench_items_deleted on public.bench_items (deleted_at) where deleted_at is not null;

alter table public.bench_profiles enable row level security;
alter table public.bench_items    enable row level security;

-- Row-level security: a signed-in person sees and changes only their own rows. The anonymous role gets nothing.
drop policy if exists bench_profiles_read_own on public.bench_profiles;
create policy bench_profiles_read_own on public.bench_profiles for select to authenticated using (user_id = auth.uid());

drop policy if exists bench_items_read_own on public.bench_items;
create policy bench_items_read_own on public.bench_items for select to authenticated using (user_id = auth.uid());
drop policy if exists bench_items_insert_own on public.bench_items;
create policy bench_items_insert_own on public.bench_items for insert to authenticated with check (user_id = auth.uid());
drop policy if exists bench_items_update_own on public.bench_items;
create policy bench_items_update_own on public.bench_items for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists bench_items_delete_own on public.bench_items;
create policy bench_items_delete_own on public.bench_items for delete to authenticated using (user_id = auth.uid());

revoke all on public.bench_profiles from anon, authenticated;
revoke all on public.bench_items    from anon, authenticated;
grant select                         on public.bench_profiles to authenticated;
grant select, insert, update, delete on public.bench_items    to authenticated;
-- (the service role bypasses RLS; the server uses it only to create the profile row and to delete the sign-in account)

-- Housekeeping: rows a person "deleted" are removed for good after 30 days. Run by hand, or schedule it (see the report).
create or replace function public.bench_purge_deleted() returns integer language sql security definer set search_path = public as $$
  with gone as (delete from public.bench_items where deleted_at is not null and deleted_at < now() - interval '30 days' returning 1)
  select count(*)::int from gone;
$$;
revoke all on function public.bench_purge_deleted() from public, anon, authenticated;

-- Dec 2026 (result v2): a saved wheelset may hold up to 4 KB (a single wheel is still held to 2 KB by the server). Run this on a project that already exists:
--   alter table public.bench_items drop constraint if exists bench_items_data_check;
--   alter table public.bench_items add constraint bench_items_data_check check (data is null or pg_column_size(data) <= 4096);

-- Dec 2026 (Bench Plus): grants keyed by email, so a person may pay or order before they ever sign in. Service role only: nobody else can read or write it.
-- Deleting my data does NOT remove these rows (a paid or gifted year is a purchase record).
create table if not exists public.bench_entitlements (
  id          uuid primary key default gen_random_uuid(),
  email_lower text not null check (email_lower = lower(email_lower) and char_length(email_lower) between 3 and 254),
  plan        text not null default 'plus' check (char_length(plan) between 1 and 20),
  until       timestamptz not null,
  source      text not null check (source in ('purchase', 'build_order')),
  order_ref   text not null check (char_length(order_ref) between 1 and 64),
  created_at  timestamptz not null default now()
);
create unique index if not exists bench_entitlements_order_ref on public.bench_entitlements (order_ref);
create index if not exists bench_entitlements_email on public.bench_entitlements (email_lower, until desc);
alter table public.bench_entitlements enable row level security;
revoke all on public.bench_entitlements from anon, authenticated;

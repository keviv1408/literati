begin;

-- Finish in-flight registrations before replacing their profile trigger and migrating its rows.
lock table auth.users in share row exclusive mode;

drop policy if exists user_profiles_select_public on public.user_profiles;
drop policy if exists user_profiles_select_authenticated on public.user_profiles;
drop policy if exists user_profiles_select_own on public.user_profiles;
create policy user_profiles_select_own on public.user_profiles for select
  to authenticated using ((select auth.uid()) = id);

drop policy if exists user_stats_select_public on public.user_stats;
drop policy if exists user_stats_select_own on public.user_stats;
create policy user_stats_select_own on public.user_stats for select
  to authenticated using ((select auth.uid()) = user_id);

revoke select on public.user_profiles, public.user_stats from public, anon;
revoke select (id, display_name, avatar_id, created_at, updated_at, default_language)
  on public.user_profiles from public, anon;

-- A null suggestion also means a player has confirmed, so backfill only when adding the column.
do $$
begin
  if not exists (
    select from information_schema.columns
    where table_schema = 'public' and table_name = 'user_profiles' and column_name = 'nickname_suggestion'
  ) then
    alter table public.user_profiles add column nickname_suggestion varchar(20);
    update public.user_profiles
      set nickname_suggestion = display_name, display_name = 'Player-' || left(gen_random_uuid()::text, 8);
  end if;
end;
$$;
grant select (nickname_suggestion) on public.user_profiles to authenticated;

insert into public.user_profiles (id, display_name, nickname_suggestion, avatar_id)
select id, nickname, nickname, 'avatar-1' from (
  select u.id, 'Player-' || left(gen_random_uuid()::text, 8) as nickname
  from auth.users u where not exists (select from public.user_profiles p where p.id = u.id)
) missing
on conflict (id) do nothing;

create or replace function public.initialize_user_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  nickname text := 'Player-' || left(gen_random_uuid()::text, 8);
begin
  insert into public.user_profiles (id, display_name, nickname_suggestion, avatar_id)
  values (new.id, nickname, nickname,
    case when new.raw_user_meta_data->>'avatar_id' ~ '^avatar-([1-9]|1[0-2])$'
      then new.raw_user_meta_data->>'avatar_id' else 'avatar-1' end)
  on conflict (id) do nothing;
  return new;
end;
$$;
revoke all on function public.initialize_user_profile() from public, anon, authenticated;

-- Both the nickname prompt and older settings clients confirm by saving display_name.
create or replace function public.confirm_profile_nickname()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.nickname_suggestion := null;
  return new;
end;
$$;
revoke all on function public.confirm_profile_nickname() from public, anon, authenticated;
drop trigger if exists confirm_profile_nickname on public.user_profiles;
create trigger confirm_profile_nickname before update of display_name on public.user_profiles
  for each row execute function public.confirm_profile_nickname();

-- Both tables reference auth.users, so PostgREST cannot infer a direct join.
create or replace function public.leaderboard_entries()
returns table(display_name varchar, avatar_id varchar, wins integer, losses integer, games_completed integer)
language sql stable set search_path = '' as $$
  select p.display_name, p.avatar_id, s.wins, s.losses, s.games_completed
  from public.user_stats s join public.user_profiles p on p.id = s.user_id
  where s.games_completed >= 5
  order by s.wins desc, s.games_completed desc, s.user_id
$$;
revoke all on function public.leaderboard_entries() from public, anon, authenticated;
grant execute on function public.leaderboard_entries() to service_role;

commit;

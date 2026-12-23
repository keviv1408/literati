-- Run on a disposable database through the player_safety migration.
\set ON_ERROR_STOP on
create temporary table schema_before as
  select table_name, column_name from information_schema.columns where table_schema = 'public';

-- A long read of the profiles, as the live site can have one, while someone else runs the script.
begin;
lock table public.user_profiles in access share mode;
\set refusal `psql -X -q -v ON_ERROR_STOP=1 -f supabase/migrations/20261223090000_player_safety.sql 2>&1`
rollback;
select set_config('test.refusal', :'refusal', false) \g /dev/null

do $$
begin
  assert current_setting('test.refusal') like '%canceling statement due to lock timeout%', 'the script must give up: ' || current_setting('test.refusal');
  assert not exists (select table_name, column_name from information_schema.columns where table_schema = 'public'
    except select table_name, column_name from schema_before), 'a script that gave up changes nothing';
end $$;

\ir ../supabase/migrations/20261223090000_player_safety.sql

do $$
begin
  assert (select count(*) = 4 from information_schema.columns where table_schema = 'public' and table_name = 'user_profiles'
    and column_name in ('age_group', 'rules_version', 'rules_agreed_at', 'age_answered_at')), 'the next run succeeds';
end $$;

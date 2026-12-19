-- Run on a disposable database migrated up to, but not including, reward_credit_by_seat_identity.
\set ON_ERROR_STOP on
create temporary table seeded (name text primary key, id uuid not null default gen_random_uuid());
insert into seeded (name) values
  ('veteran'), ('regular'), ('leaver'), ('held'), ('claimant'), ('guest'), ('second_guest'), ('reset'), ('newcomer');
insert into auth.users (id) select id from seeded where name not in ('guest', 'second_guest');

create function pg_temp.seat(person text, team integer, extra jsonb default '{}') returns jsonb
language sql as $$
  select jsonb_build_object('playerId', (select id from seeded where name = person), 'teamId', team) || extra
$$;

create function pg_temp.finish(code text, seats jsonb) returns uuid
language plpgsql as $$
declare
  room uuid := gen_random_uuid();
  generation uuid := gen_random_uuid();
begin
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
    values (room, code, 'invite-' || code, 'spectate-' || code, 6, 'remove_7s', 'starting', generation);
  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  perform public.complete_game_update(room, generation, 1, gen_random_uuid(), null,
    jsonb_build_object('status', 'completed', 'winner', 1, 'players', seats, 'moveHistory', '[]'::jsonb), 'completed');
  return generation;
end;
$$;

-- Games from before the ledger exist only in stats.
update public.user_stats set games_completed = 4 where user_id = (select id from seeded where name = 'veteran');
select pg_temp.finish('MIGR01', jsonb_build_array(
  pg_temp.seat('regular', 1), pg_temp.seat('veteran', 2),
  pg_temp.seat('leaver', 1, '{"isBot": true, "abandoned": true, "movesBeforeAbandon": 0}'),
  pg_temp.seat('held', 2, '{"isBot": true, "botReplacedAt": 1}'),
  pg_temp.seat('guest', 1, '{"isGuest": true}'), pg_temp.seat('second_guest', 2, '{"isGuest": true}'),
  pg_temp.seat('reset', 1),
  jsonb_build_object('playerId', 'bot_1_7', 'teamId', 2, 'isBot', true)));
select added from public.claim_reward_finishes((select id from seeded where name = 'claimant'),
  array[(select receipt from public.reward_finishes where seat_player_id = (select id from seeded where name = 'guest'))]);
select added from public.claim_reward_finishes((select id from seeded where name = 'leaver'),
  array[(select receipt from public.reward_finishes where seat_player_id = (select id from seeded where name = 'second_guest'))]);
-- Stats can drift below the ledger, which leaves a negative baseline.
update public.user_stats set games_completed = 0 where user_id = (select id from seeded where name = 'reset');

create temporary table before_totals as select id, public.reward_total(id) as total from auth.users;
do $$ begin
  assert (select array_agg(total order by name) from seeded join before_totals using (id))
    = array[1, 0, 2, 0, 1, 0, 5]::bigint[], 'unexpected seeded totals';
end $$;

\ir ../supabase/migrations/20261219020000_reward_credit_by_seat_identity.sql

do $$ begin
  assert not exists (select from before_totals b where public.reward_total(b.id) <> b.total), 'a total moved';
  assert (select count(*) from public.reward_baselines where games < 0) = 1;
  assert not has_table_privilege('anon', 'public.reward_baselines', 'select');
  assert not has_table_privilege('authenticated', 'public.reward_baselines', 'select');
end $$;

select pg_temp.finish('MIGR02', jsonb_build_array(
  pg_temp.seat('regular', 1), pg_temp.seat('veteran', 2),
  pg_temp.seat('leaver', 1, '{"isBot": true, "abandoned": true, "movesBeforeAbandon": 0}'),
  pg_temp.seat('held', 2, '{"isBot": true}'), pg_temp.seat('newcomer', 1), pg_temp.seat('reset', 2),
  jsonb_build_object('playerId', 'bot_1_6', 'teamId', 1, 'isBot', true)));
do $$ begin
  assert not exists (
    select from before_totals b join seeded s using (id)
    where public.reward_total(b.id) <> b.total + (s.name in ('regular', 'veteran', 'leaver', 'held', 'newcomer', 'reset'))::integer
  ), 'one more match did not add exactly one';
end $$;

select set_config('test.veteran', id::text, false) from seeded where name = 'veteran';
set role service_role;
do $$ begin
  assert public.reward_total(current_setting('test.veteran')::uuid) = 6;
end $$;
reset role;

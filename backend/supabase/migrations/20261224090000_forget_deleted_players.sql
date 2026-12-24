-- Takes a deleted player out of saved games and reward records. Every statement can run again.
begin;
-- While this waits for a lock, the site waits behind it. It stops instead, changes nothing and can be run again.
set local lock_timeout = '5s';

-- Reads every saved game, unless the caller knows which ones the player was in.
create or replace function public.forget_player_games(p_player uuid, p_rooms uuid[] default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  room record;
  new_id text;
  state jsonb;
begin
  -- The server would write a running game back, and the others still play it. forget_deleted_players comes back for it.
  for room in
    select id, game_state from public.rooms
    where (p_rooms is null or id = any(p_rooms))
      and status in ('completed', 'cancelled', 'abandoned') and strpos(game_state::text, p_player::text) > 0
    order by id for update
  loop
    -- A new one for each room, so that nobody can tell which games the same player was in.
    new_id := 'deleted-' || gen_random_uuid();
    state := replace(room.game_state::text, p_player::text, new_id)::jsonb;
    if jsonb_typeof(state->'players') = 'array' then
      state := state || jsonb_build_object('players', (
        select coalesce(jsonb_agg(case when seat.value->>'playerId' = new_id
            then seat.value - '{customTaunts,guestRecoveryKey,agreed,adult}'::text[] || '{"displayName": "Deleted player"}'
            else seat.value end order by seat.place), '[]')
        from jsonb_array_elements(state->'players') with ordinality as seat(value, place)));
    end if;
    -- The last move is a sentence with names in it.
    update public.rooms set game_state = state || '{"lastMove": null}' where id = room.id;
    delete from public.game_updates where room_id = room.id;
  end loop;
  update public.rooms set host_guest_id = null
  where host_guest_id = p_player and status in ('completed', 'cancelled', 'abandoned');

  update public.game_taunt_snapshots as snapshot set recordings = (
    select coalesce(jsonb_agg(line.value order by line.place), '[]')
    from jsonb_array_elements(snapshot.recordings) with ordinality as line(value, place)
    where line.value->>'playerId' is distinct from p_player::text)
  where snapshot.recordings @> jsonb_build_array(jsonb_build_object('playerId', p_player))
    and not exists (select from public.rooms where id = snapshot.room_id and status in ('starting', 'in_progress'));

  delete from public.reward_finishes where seat_player_id = p_player and receipt is null;
  update public.reward_finishes set seat_player_id = gen_random_uuid() where seat_player_id = p_player;
  -- Without a redeemer the receipt could be used a second time.
  update public.reward_finishes set redeemed_by = gen_random_uuid(), credited_account = null where redeemed_by = p_player;
end $$;

-- For the games that were still running when the account was deleted.
-- "row_security = off" makes it fail if a policy hides accounts. Without that, a hidden account would count as deleted.
create or replace function public.forget_deleted_players(p_since timestamptz) returns void
language plpgsql security definer set search_path = '' set row_security = off as $$
declare
  gone record;
begin
  for gone in
    select player, coalesce(array_agg(distinct room_id) filter (where room_id is not null), '{}') as rooms
    from (
      select (seat->>'playerId')::uuid as player, id as room_id
      from public.rooms
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(game_state->'players') = 'array' then game_state->'players' else '[]' end) as seat
      where status in ('completed', 'cancelled', 'abandoned') and updated_at >= p_since
        and seat->>'isGuest' is distinct from 'true'
        and seat->>'playerId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and not exists (select from auth.users where id::text = lower(seat->>'playerId'))
      union all
      -- A rematch replaces the game before it, but not its reward records.
      select credited_account, null from public.reward_finishes
      where credited_account is not null and not exists (select from auth.users where id = credited_account)
    ) as found
    group by player
  loop
    perform public.forget_player_games(gone.player, gone.rooms);
  end loop;

  -- The server saves the votes for a rematch from memory, maybe after the seat got its new ID. An hour later nothing reads them.
  update public.rooms set game_state = game_state - 'rematchWindow'
  where status in ('completed', 'cancelled', 'abandoned') and updated_at >= p_since and updated_at < now() - interval '1 hour'
    and jsonb_typeof(game_state#>'{rematchWindow,approvedVotes}') = 'object'
    and exists (
      select from jsonb_object_keys(case when jsonb_typeof(game_state#>'{rematchWindow,approvedVotes}') = 'object'
        then game_state#>'{rematchWindow,approvedVotes}' else '{}' end) as voter
      where not game_state->'players' @> jsonb_build_array(jsonb_build_object('playerId', voter)));
end $$;

create or replace function public.forget_deleted_player() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- A merge that runs now would write rows that the statements below do not see.
  perform pg_advisory_xact_lock(hashtextextended('merge_guest_safety', 0));
  delete from public.player_blocks where blocker_id = old.id or blocked_id = old.id;
  update public.player_blocks set copied_to = array_remove(copied_to, old.id) where old.id = any(copied_to);
  -- A name restriction holds what the player typed and has no use without the account.
  delete from public.player_restrictions where player_id = old.id and kind = 'name';
  delete from public.room_players where player_id = old.id;
  delete from public.room_voice_sessions where player_id = old.id;
  delete from public.room_lines where player_id = old.id;
  update public.player_reports set reporter_id = null where reporter_id = old.id;
  perform public.forget_player_games(old.id);
  return old;
end $$;

create or replace function public.purge_player_safety() returns void
language sql security invoker set search_path = '' as $$
  delete from public.room_players where last_seen_at < now() - interval '30 days';
  delete from public.room_voice_sessions where coalesce(left_at, joined_at) < now() - interval '30 days';
  delete from public.room_lines where recorded_at < now() - interval '30 days';
  delete from public.player_reports where closed_at < now() - interval '90 days';
  delete from public.player_restrictions where least(lifted_at, expires_at) < now() - interval '1 year';
  delete from public.moderator_log where created_at < now() - interval '1 year';
  delete from public.player_blocks where blocker_is_guest and created_at < now() - interval '180 days';
  -- Not all games, because each one has to be read in full.
  select public.forget_deleted_players(now() - interval '7 days');
$$;

revoke all on function public.forget_player_games(uuid, uuid[]), public.forget_deleted_players(timestamptz)
  from public, anon, authenticated;
grant execute on function public.forget_player_games(uuid, uuid[]), public.forget_deleted_players(timestamptz) to service_role;

-- The accounts deleted before this.
select public.forget_deleted_players('-infinity');

commit;

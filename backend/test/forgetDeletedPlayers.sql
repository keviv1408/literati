\set ON_ERROR_STOP on
begin;

-- An upgrade test leaves some of its own.
delete from public.rooms;
delete from public.reward_finishes;

-- Supabase Auth deletes a user with its own role.
grant usage on schema auth to supabase_auth_admin;
grant select, delete on auth.users to supabase_auth_admin;

/* Every table with a row that holds this text. */
create function pg_temp.found_in(needle text) returns text[] language plpgsql as $$
declare
  place text;
  hit boolean;
  places text[] := '{}';
begin
  for place in select format('%I.%I', schemaname, tablename) from pg_tables where schemaname in ('public', 'auth') order by 1 loop
    execute format('select exists (select from %s as line where strpos(line::text, $1) > 0)', place) into hit using needle;
    if hit then places := places || place; end if;
  end loop;
  return places;
end $$;

create function pg_temp.game(p_leaver uuid, p_friend uuid, p_guest uuid, p_status text) returns jsonb language sql as $$
  select jsonb_build_object('status', p_status, 'winner', 1, 'hostPlayerId', p_leaver, 'lastMove', 'Private Name asked Aiko for the 4 of clubs',
    'players', jsonb_build_array(
      jsonb_build_object('playerId', p_leaver, 'teamId', 1, 'displayName', 'Private Name', 'avatarId', 'avatar-4', 'isGuest', false, 'agreed', true,
        'customTaunts', jsonb_build_array(jsonb_build_object('text', 'Private line', 'audioUrl', 'https://x.test/' || p_leaver || '/1.wav'))),
      jsonb_build_object('playerId', p_friend, 'teamId', 2, 'displayName', 'Aiko', 'isGuest', false, 'agreed', true,
        'customTaunts', jsonb_build_array(jsonb_build_object('text', 'Kept line'))),
      jsonb_build_object('playerId', p_guest, 'teamId', 1, 'displayName', 'Gus', 'isGuest', true),
      jsonb_build_object('playerId', 'bot_1700000000000_5', 'teamId', 2, 'displayName', 'Bot', 'isBot', true)),
    'hands', jsonb_build_object(p_leaver, jsonb_build_array('4_c'), p_friend, '[]'::jsonb),
    'declaredSuits', jsonb_build_object('low_c', jsonb_build_object('teamId', 1, 'declaredBy', p_leaver)),
    'moveHistory', jsonb_build_array(
      jsonb_build_object('type', 'ask', 'askerId', p_leaver, 'targetId', p_friend),
      jsonb_build_object('type', 'declaration', 'declarerId', p_leaver, 'correct', true, 'assignment', jsonb_build_object('4_c', p_leaver))))
$$;

create function pg_temp.new_room(p_code text, p_leaver uuid, p_friend uuid, p_guest uuid, p_status public.room_status) returns uuid
language sql as $$
  insert into public.rooms (code, invite_code, spectator_token, host_user_id, player_count, card_removal_variant, status, game_generation, game_state)
  values (p_code, 'invite-' || p_code, 'spectate-' || p_code, p_leaver, 6, 'remove_7s', p_status, gen_random_uuid(),
    pg_temp.game(p_leaver, p_friend, p_guest, p_status::text))
  returning id
$$;

do $$
declare
  leaver constant uuid := gen_random_uuid();
  friend constant uuid := gen_random_uuid();
  guest constant uuid := gen_random_uuid();
  spent constant uuid := gen_random_uuid();
  unspent constant uuid := gen_random_uuid();
  finished uuid;
  closed uuid;
  running uuid;
  before jsonb;
  state jsonb;
  seat text;
begin
  insert into auth.users (id) values (leaver), (friend);
  finished := pg_temp.new_room('FORGT1', leaver, friend, guest, 'completed');
  closed := pg_temp.new_room('FORGT2', leaver, friend, guest, 'abandoned');
  running := pg_temp.new_room('FORGT3', leaver, friend, guest, 'in_progress');
  insert into public.game_updates (room_id, sequence, event) values
    (closed, 1, jsonb_build_object('askerId', leaver)), (running, 1, jsonb_build_object('askerId', leaver));
  insert into public.game_taunt_snapshots (room_id, generation, recordings)
    select id, game_generation, jsonb_build_array(
      jsonb_build_object('playerId', friend, 'customTaunts', '["Kept line"]'::jsonb),
      jsonb_build_object('playerId', leaver, 'customTaunts', '["Private line"]'::jsonb))
    from public.rooms where id in (finished, closed, running);
  insert into public.reward_finishes (match_generation, seat_player_id, receipt, credited_account, redeemed_by) values
    (gen_random_uuid(), leaver, null, leaver, null),
    (gen_random_uuid(), friend, null, friend, null),
    (gen_random_uuid(), guest, spent, leaver, leaver),
    (gen_random_uuid(), guest, unspent, null, null);
  before := (select game_state from public.rooms where id = running);

  set local role supabase_auth_admin;
  delete from auth.users where id = leaver;
  assert found, 'the account must be deleted';
  reset role;

  -- Its own game goes on, with everything the server needs to bring it back.
  assert (select game_state = before from public.rooms where id = running), 'a running game stays as it is';
  assert pg_temp.found_in(leaver::text) = array['public.game_taunt_snapshots', 'public.game_updates', 'public.rooms'];
  assert (select array_agg(room_id) = array[running] from public.game_updates);
  assert (select bool_and((recordings @> jsonb_build_array(jsonb_build_object('playerId', leaver))) = (room_id = running)
    and recordings->0->>'playerId' = friend::text) from public.game_taunt_snapshots), 'the lines of the others stay';

  state := (select game_state from public.rooms where id = finished);
  seat := state#>>'{players,0,playerId}';
  assert seat ~ '^deleted-[0-9a-f-]{36}$', 'the seat gets a new ID that is no account''s: ' || seat;
  assert state->'players'->0 = jsonb_build_object('playerId', seat, 'teamId', 1, 'displayName', 'Deleted player', 'avatarId', 'avatar-4', 'isGuest', false);
  assert (state->'players') - 0 = (before->'players') - 0, 'the other seats stay as they were';
  assert state->>'hostPlayerId' = seat and state->'hands' ? seat and state#>>'{declaredSuits,low_c,declaredBy}' = seat
    and state#>>'{moveHistory,0,askerId}' = seat and state#>>'{moveHistory,1,assignment,4_c}' = seat, 'the game still adds up';
  assert state->'lastMove' = 'null' and state->>'winner' = '1' and state->>'status' = 'completed';
  assert (select game_state#>>'{players,0,playerId}' ~ '^deleted-' and game_state#>>'{players,0,playerId}' <> seat
    and status = 'abandoned' from public.rooms where id = closed), 'two games must not show that it was the same player';

  assert (select count(*) = 3 from public.reward_finishes), 'the finish of the account goes';
  assert (select seat_player_id = guest and credited_account is null and redeemed_by is not null from public.reward_finishes where receipt = spent);
  assert (select settled = array[spent] and added = 0 from public.claim_reward_finishes(friend, array[spent])), 'a spent receipt stays spent';
  assert (select added = 1 from public.claim_reward_finishes(friend, array[unspent])), 'a guest keeps what nobody used';

  -- The game ends after its player is gone. Then the daily cleanup finds it.
  update public.rooms set status = 'completed' where id = running;
  insert into public.reward_finishes (match_generation, seat_player_id, credited_account) values (gen_random_uuid(), leaver, leaver);
  set local role service_role;
  perform public.purge_player_safety();
  reset role;
  assert pg_temp.found_in(leaver::text) = '{}' and pg_temp.found_in('Private') = '{}', 'nothing is left of the account';
  assert (select bool_and((game_state->'players') - 0 = (before->'players') - 0) from public.rooms), 'the friend and the guest stay in every game';

  insert into public.reward_finishes (match_generation, seat_player_id, credited_account) values (gen_random_uuid(), leaver, leaver);
  perform public.purge_player_safety();
  assert pg_temp.found_in(leaver::text) = '{}', 'a reward record goes also when a rematch has replaced its game';

  -- The server approves a rematch with the votes it has in memory, also after the seat got its new ID.
  update public.rooms set game_state = game_state || jsonb_build_object('rematchWindow', jsonb_build_object('roundId', running,
    'approvedVotes', jsonb_build_object(guest, true, friend, true, case id when finished then leaver::text else game_state#>>'{players,0,playerId}' end, true)))
    where id in (finished, closed);
  perform public.purge_player_safety();
  assert (select bool_and(game_state ? 'rematchWindow') from public.rooms where id in (finished, closed)), 'a rematch that can still start keeps its votes';
  alter table public.rooms disable trigger rooms_updated_at;
  update public.rooms set updated_at = now() - interval '2 hours' where id in (finished, closed);
  alter table public.rooms enable trigger rooms_updated_at;
  perform public.purge_player_safety();
  assert pg_temp.found_in(leaver::text) = '{}', 'the votes go when nobody can start the rematch any more';
  assert (select game_state ? 'rematchWindow' from public.rooms where id = closed), 'votes without a deleted player stay';

  -- A guest has no account to delete, so the runbook calls it by hand.
  update public.rooms set host_guest_id = guest where id = finished;
  set local role service_role;
  perform public.forget_player_games(guest);
  reset role;
  assert pg_temp.found_in(guest::text) = '{}' and pg_temp.found_in('Gus') = '{}';
  assert (select count(*) = 2 from public.reward_finishes where receipt in (spent, unspent) and redeemed_by is not null);
end $$;

-- Rooms from before the first deal, and states without seats, stop nothing.
do $$
declare
  player constant uuid := gen_random_uuid();
begin
  insert into public.rooms (code, invite_code, spectator_token, player_count, card_removal_variant, status, game_state) values
    ('FORGT4', 'i4', 's4', 6, 'remove_7s', 'cancelled', null),
    ('FORGT5', 'i5', 's5', 6, 'remove_7s', 'abandoned', jsonb_build_object('hostPlayerId', player));
  perform public.forget_deleted_players('-infinity');
  perform public.forget_player_games(player);
  assert (select game_state is null from public.rooms where code = 'FORGT4');
  assert (select game_state->>'hostPlayerId' ~ '^deleted-' and not game_state ? 'players' from public.rooms where code = 'FORGT5');
end $$;

do $$
declare
  role text;
  name text;
begin
  foreach role in array array['anon', 'authenticated'] loop
    foreach name in array array['forget_player_games(uuid, uuid[])', 'forget_deleted_players(timestamptz)', 'purge_player_safety()'] loop
      assert not has_function_privilege(role, 'public.' || name, 'execute'), role || ' must not call ' || name;
    end loop;
  end loop;
end $$;

rollback;

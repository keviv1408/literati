\set ON_ERROR_STOP on
begin;

insert into auth.users(id) values ('10101010-0000-4000-8000-000000000001');
insert into public.rooms(id, code, host_guest_id, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
  values ('10101010-0000-4000-8000-000000000004', 'LEAVE1', '10101010-0000-4000-8000-000000000002',
          'invite-leave1', 'spectate-leave1', 6, 'remove_7s', 'starting', '10101010-0000-4000-8000-000000000005');

set local role literati_game_writer;
do $$
declare
  room uuid := '10101010-0000-4000-8000-000000000004';
  generation uuid := '10101010-0000-4000-8000-000000000005';
  member uuid := '10101010-0000-4000-8000-000000000001';
  host uuid := '10101010-0000-4000-8000-000000000002';
  guest uuid := '10101010-0000-4000-8000-000000000003';
  snapshot jsonb := jsonb_build_object('status', 'active', 'hostPlayerId', host, 'players', jsonb_build_array(
    jsonb_build_object('playerId', host, 'isGuest', true), jsonb_build_object('playerId', member, 'isGuest', false),
    jsonb_build_object('playerId', guest, 'isGuest', true)));
begin
  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, snapshot, 'in_progress');
  snapshot := jsonb_set(jsonb_set(snapshot, '{players,0,abandoned}', 'true'), '{hostPlayerId}', to_jsonb(member));
  perform public.save_game_update(room, generation, 1, gen_random_uuid(), null, snapshot, 'in_progress');
end $$;
reset role;
do $$ begin
  assert (select host_guest_id is null and host_user_id::text = game_state->>'hostPlayerId' from public.rooms where code = 'LEAVE1');
end $$;

set local role literati_game_writer;
do $$
declare
  room uuid := '10101010-0000-4000-8000-000000000004';
  generation uuid := '10101010-0000-4000-8000-000000000005';
  last_write uuid := gen_random_uuid();
  snapshot jsonb;
begin
  select game_state into strict snapshot from public.rooms where id = room;
  snapshot := jsonb_set(jsonb_set(snapshot, '{players,1,abandoned}', 'true'), '{hostPlayerId}', snapshot#>'{players,2,playerId}');
  perform public.save_game_update(room, generation, 2, last_write, null, snapshot, 'in_progress');
  perform public.save_game_update(room, generation, 2, last_write, null, snapshot, 'in_progress');
end $$;
reset role;
do $$ begin
  assert (select host_user_id is null and host_guest_id::text = game_state->>'hostPlayerId' from public.rooms where code = 'LEAVE1');
end $$;
rollback;

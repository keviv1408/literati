\set ON_ERROR_STOP on
begin;

do $$
declare
  room uuid := gen_random_uuid();
  round_id uuid := gen_random_uuid();
  votes jsonb := '{"host":true,"guest":true}';
  snapshot jsonb := jsonb_build_object('status', 'completed', 'rematchWindow',
    jsonb_build_object('roundId', round_id, 'expiresAt', 12345));
begin
  insert into public.rooms (id, code, invite_code, player_count, card_removal_variant, status, game_state)
    values (room, 'VOTE01', 'rematch-fixture', 6, 'remove_7s', 'completed', snapshot);

  assert not public.approve_game_rematch(room, gen_random_uuid(), votes);
  assert public.approve_game_rematch(room, round_id, votes);
  assert public.approve_game_rematch(room, round_id, votes);
  assert (select game_state = jsonb_set(snapshot, '{rematchWindow,approvedVotes}', votes)
            from public.rooms where id = room);
  update public.rooms set status = 'starting' where id = room;
  assert not public.approve_game_rematch(room, round_id, votes);
  assert not has_function_privilege('anon', 'public.approve_game_rematch(uuid,uuid,jsonb)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.approve_game_rematch(uuid,uuid,jsonb)', 'EXECUTE');
  assert has_function_privilege('service_role', 'public.approve_game_rematch(uuid,uuid,jsonb)', 'EXECUTE');
end $$;

rollback;

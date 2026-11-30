\set ON_ERROR_STOP on
begin;

do $$
begin
  assert not has_table_privilege('authenticated', 'public.game_updates', 'SELECT');
  assert not has_table_privilege('anon', 'public.game_updates', 'SELECT');
  assert not has_function_privilege('authenticated',
    'public.save_game_update(uuid,uuid,integer,uuid,jsonb,jsonb,public.room_status)', 'EXECUTE');
  assert not has_function_privilege('anon',
    'public.save_game_update(uuid,uuid,integer,uuid,jsonb,jsonb,public.room_status)', 'EXECUTE');
end $$;

set local role service_role;

do $$
declare
  room uuid := gen_random_uuid();
  first_game uuid := gen_random_uuid();
  rematch uuid := gen_random_uuid();
  start_write uuid := gen_random_uuid();
  first_write uuid := gen_random_uuid();
  end_write uuid := gen_random_uuid();
  active jsonb := '{"status":"active","moveHistory":[]}';
  event jsonb := '{"changes":[[["currentTurnPlayerId"],"p1"]]}';
begin
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
  values (room, 'WRITE1', 'invite-write1', 'spectate-write1', 6, 'remove_7s', 'starting', first_game);

  perform public.save_game_update(room, first_game, 0, start_write, null, active, 'in_progress');
  perform public.save_game_update(room, first_game, 0, start_write, null, active, 'in_progress');
  perform public.save_game_update(room, first_game, 1, first_write, event, null, 'in_progress');
  perform public.save_game_update(room, first_game, 1, first_write, event, null, 'in_progress');

  assert (select count(*) = 1 from public.game_updates where room_id = room);
  assert (select game_state = active and game_sequence = 1 and checkpoint_sequence = 0
          from public.rooms where id = room);

  begin
    perform public.save_game_update(room, first_game, 1, gen_random_uuid(), event, null, 'in_progress');
    assert false, 'concurrent writer overwrote a committed event';
  exception when raise_exception then null;
  end;
  begin
    perform public.save_game_update(room, first_game, 3, gen_random_uuid(), event, null, 'in_progress');
    assert false, 'missing event accepted';
  exception when raise_exception then null;
  end;

  perform public.save_game_update(room, first_game, 2, end_write, null, '{"status":"completed"}', 'completed');
  perform public.save_game_update(room, first_game, 2, end_write, null, '{"status":"completed"}', 'completed');
  assert (select count(*) = 0 from public.game_updates where room_id = room);
  assert (select status = 'completed' and game_sequence = 2 and checkpoint_sequence = 2
          from public.rooms where id = room);

  update public.rooms set status = 'starting', game_start_id = rematch where id = room;
  begin
    perform public.save_game_update(room, first_game, 0, start_write, null, active, 'in_progress');
    assert false, 'previous initial checkpoint claimed the rematch';
  exception when raise_exception then null;
  end;
  perform public.save_game_update(room, rematch, 0, gen_random_uuid(), null, active, 'in_progress');
  begin
    perform public.save_game_update(room, first_game, 1, first_write, event, null, 'in_progress');
    assert false, 'previous generation changed the rematch';
  exception when raise_exception then null;
  end;
  perform public.save_game_update(room, rematch, 1, gen_random_uuid(), null, '{"status":"abandoned"}', 'abandoned');
  begin
    perform public.save_game_update(room, rematch, 2, gen_random_uuid(), event, null, 'in_progress');
    assert false, 'late event reopened an abandoned room';
  exception when raise_exception then null;
  end;
  assert (select status = 'abandoned' and game_sequence = 1 from public.rooms where id = room);

  room := gen_random_uuid();
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_state)
  values (room, 'WRITE2', 'invite-write2', 'spectate-write2', 6, 'remove_7s', 'in_progress', active);
  perform public.save_game_update(room, room, 1, gen_random_uuid(), null, active, 'in_progress');
  perform public.save_game_update(room, room, 2, gen_random_uuid(), event, null, 'in_progress');
  assert (select game_generation = room and game_sequence = 2 and checkpoint_sequence = 1
          from public.rooms where id = room);
end $$;

set local role authenticated;
do $$
begin
  assert not exists (select 1 from public.rooms where code in ('WRITE1', 'WRITE2'));
exception when insufficient_privilege then null;
end $$;

rollback;

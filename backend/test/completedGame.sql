\set ON_ERROR_STOP on
begin;

do $$
declare
  room uuid := gen_random_uuid();
  generation uuid := gen_random_uuid();
  last_write uuid := gen_random_uuid();
  winner uuid := gen_random_uuid();
  loser uuid := gen_random_uuid();
  leaver uuid := gen_random_uuid();
  quiet uuid := gen_random_uuid();
  guest uuid := gen_random_uuid();
  bot uuid := gen_random_uuid();
  deleted_account uuid := gen_random_uuid();
  vote uuid := gen_random_uuid();
  checkpoint jsonb;
begin
  insert into auth.users (id) values (winner), (loser), (leaver), (quiet), (guest), (bot);
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
    values (room, 'DONE01', 'invite-done01', 'spectate-done01', 8, 'remove_7s', 'starting', generation);
  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  checkpoint := jsonb_build_object('status', 'completed', 'winner', 1,
    'rematchWindow', jsonb_build_object('roundId', vote, 'expiresAt', 12345),
    'players', jsonb_build_array(
      jsonb_build_object('playerId', winner, 'teamId', 1), jsonb_build_object('playerId', loser, 'teamId', 2),
      jsonb_build_object('playerId', quiet, 'teamId', 1), jsonb_build_object('playerId', deleted_account, 'teamId', 2),
      jsonb_build_object('playerId', guest, 'teamId', 1, 'isGuest', true),
      jsonb_build_object('playerId', leaver, 'teamId', 2, 'isBot', true, 'abandoned', true, 'movesBeforeAbandon', 5),
      jsonb_build_object('playerId', gen_random_uuid(), 'teamId', 1, 'isGuest', true, 'isBot', true, 'abandoned', true),
      jsonb_build_object('playerId', bot, 'teamId', 2, 'isBot', true)),
    'moveHistory', jsonb_build_array(
      jsonb_build_object('type', 'declaration', 'declarerId', winner, 'correct', true),
      jsonb_build_object('type', 'declaration', 'declarerId', winner, 'correct', false),
      jsonb_build_object('type', 'ask', 'askerId', winner),
      jsonb_build_object('type', 'declaration', 'declarerId', loser, 'correct', false, 'timedOut', true),
      jsonb_build_object('type', 'declaration', 'declarerId', leaver, 'correct', false),
      jsonb_build_object('type', 'declaration', 'declarerId', leaver, 'correct', true)));

  begin
    perform public.complete_game_update(room, generation, 1, last_write, null,
      jsonb_set(checkpoint, '{players,0,playerId}', '"malformed"'), 'completed');
    assert false, 'partial final save accepted';
  exception when invalid_text_representation then null;
  end;
  assert (select status = 'in_progress' and game_sequence = 0 from public.rooms where id = room);
  assert (select sum(games_completed) = 0 from public.user_stats where user_id in (winner, loser, quiet, guest, bot));

  perform public.complete_game_update(room, generation, 1, last_write, null, checkpoint, 'completed');
  perform public.complete_game_update(room, generation, 1, last_write, null, checkpoint, 'completed');
  assert (select (games_played,games_completed,wins,losses,declarations_correct,declarations_incorrect,declarations_attempted)
          = (1,1,1,0,1,1,2) from public.user_stats where user_id = winner);
  assert (select (games_played,games_completed,wins,losses,declarations_correct,declarations_incorrect,declarations_attempted)
          = (1,1,0,1,0,1,1) from public.user_stats where user_id = loser);
  assert (select (games_completed,declarations_attempted) = (1,0) from public.user_stats where user_id = quiet);
  assert (select (games_played,games_completed,wins,losses,declarations_correct,declarations_incorrect,declarations_attempted)
          = (1,1,0,1,0,1,1) from public.user_stats where user_id = leaver);
  assert (select credited_account = leaver from public.reward_finishes where match_generation = generation and seat_player_id = leaver);
  assert (select sum(games_completed) = 0 from public.user_stats where user_id in (guest,bot));

  assert not public.close_game_rematch(room, gen_random_uuid());
  assert public.close_game_rematch(room, vote);
  perform public.complete_game_update(room, generation, 1, last_write, null, checkpoint, 'completed');
  assert (select status = 'completed' and not game_state ? 'rematchWindow' from public.rooms where id = room);
  assert not has_function_privilege('authenticated',
    'public.complete_game_update(uuid,uuid,integer,uuid,jsonb,jsonb,public.room_status)', 'EXECUTE');
  assert not has_function_privilege('anon', 'public.close_game_rematch(uuid,uuid)', 'EXECUTE');

  -- A rolling deployment may retry a completed checkpoint that the previous binary accounted for.
  update public.rooms set status = 'starting', game_start_id = room where id = room;
  perform public.save_game_update(room, room, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  perform public.save_game_update(room, room, 1, last_write, null, checkpoint - 'rematchWindow', 'completed');
  perform public.complete_game_update(room, room, 1, last_write, null, checkpoint, 'completed');
  assert (select games_completed = 1 from public.user_stats where user_id = winner);
end $$;
rollback;

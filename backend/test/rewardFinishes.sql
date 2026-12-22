\set ON_ERROR_STOP on
begin;

do $$
declare
  room uuid := gen_random_uuid();
  generation uuid := gen_random_uuid();
  last_write uuid := gen_random_uuid();
  winner uuid := gen_random_uuid();
  loser uuid := gen_random_uuid();
  quiet uuid := gen_random_uuid();
  guest uuid := gen_random_uuid();
  claimant uuid := gen_random_uuid();
  bot text := 'bot_1700000000000_5';
  deleted_account uuid := gen_random_uuid();
  vote uuid := gen_random_uuid();
  checkpoint jsonb;
begin
  insert into auth.users (id) values (winner), (loser), (quiet), (guest);
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
    values (room, 'DONE01', 'invite-done01', 'spectate-done01', 6, 'remove_7s', 'starting', generation);
  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  checkpoint := jsonb_build_object('status', 'completed', 'winner', 1,
    'rematchWindow', jsonb_build_object('roundId', vote, 'expiresAt', 12345),
    'players', jsonb_build_array(
      jsonb_build_object('playerId', winner, 'teamId', 1), jsonb_build_object('playerId', loser, 'teamId', 2),
      jsonb_build_object('playerId', quiet, 'teamId', 1), jsonb_build_object('playerId', deleted_account, 'teamId', 2),
      jsonb_build_object('playerId', guest, 'teamId', 1, 'isGuest', true),
      jsonb_build_object('playerId', bot, 'teamId', 2, 'isBot', true)),
    'moveHistory', jsonb_build_array(
      jsonb_build_object('type', 'declaration', 'declarerId', winner, 'correct', true),
      jsonb_build_object('type', 'declaration', 'declarerId', winner, 'correct', false),
      jsonb_build_object('type', 'ask', 'askerId', winner),
      jsonb_build_object('type', 'declaration', 'declarerId', loser, 'correct', false, 'timedOut', true)));

  begin
    perform public.complete_game_update(room, generation, 1, last_write, null,
      jsonb_set(checkpoint, '{players,0,teamId}', '"malformed"'), 'completed');
    assert false, 'partial final save accepted';
  exception when invalid_text_representation then null;
  end;
  assert (select status = 'in_progress' and game_sequence = 0 from public.rooms where id = room);
  assert (select sum(games_completed) = 0 from public.user_stats where user_id in (winner, loser, quiet, guest));

  perform public.complete_game_update(room, generation, 1, last_write, null, checkpoint, 'completed');
  perform public.complete_game_update(room, generation, 1, last_write, null, checkpoint, 'completed');
  assert (select (games_played,games_completed,wins,losses,declarations_correct,declarations_incorrect,declarations_attempted)
          = (1,1,1,0,1,1,2) from public.user_stats where user_id = winner);
  assert (select (games_played,games_completed,wins,losses,declarations_correct,declarations_incorrect,declarations_attempted)
          = (1,1,0,1,0,1,1) from public.user_stats where user_id = loser);
  assert (select (games_completed,declarations_attempted) = (1,0) from public.user_stats where user_id = quiet);
  assert (select sum(games_completed) = 0 from public.user_stats where user_id = guest);

  assert (select count(*) = 1 from public.reward_finishes where receipt is not null and match_generation = generation);
  assert (select count(*) = 5 from public.reward_finishes where match_generation = generation);
  assert (public.reward_progress(loser)->'owned') ? 'impossible-hotel';
  assert (select added = 0 from public.claim_reward_finishes(winner, array[(select receipt from public.reward_finishes where seat_player_id = guest)]));
  update public.rooms set status = 'starting', game_start_id = room where id = room;
  perform public.save_game_update(room, room, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  perform public.complete_game_update(room, room, 1, last_write, null, checkpoint, 'completed');
  assert (select games_completed = 2 from public.user_stats where user_id = loser);
  assert (select count(*) = 2 from public.reward_finishes where seat_player_id = guest and receipt is not null);
  insert into auth.users(id) values(claimant);
  assert (select added = 1 from public.claim_reward_finishes(claimant, array[(select receipt from public.reward_finishes where seat_player_id=guest and match_generation=room)]));
  assert public.reward_total(claimant) = 1;
  assert public.reward_progress(claimant)->'owned' = '["impossible-hotel"]'::jsonb;
  update public.user_profiles set deck_id='impossible-hotel' where id=claimant;
  assert (select added = 0 from public.claim_reward_finishes(claimant, array[(select receipt from public.reward_finishes where seat_player_id=guest and match_generation=room)]));
  begin
    insert into public.reward_finishes(match_generation, seat_player_id, credited_account) values (room, gen_random_uuid(), claimant);
    assert false, 'a second reward for the same account and match was accepted';
  exception when unique_violation then null;
  end;
end $$;
-- Every human seat earns one credit, whoever controls it at the end.
do $$
declare
  room uuid := gen_random_uuid();
  generation uuid := gen_random_uuid();
  final_write uuid := gen_random_uuid();
  in_hold uuid := gen_random_uuid();
  window_open uuid := gen_random_uuid();
  expired uuid := gen_random_uuid();
  leaver uuid := gen_random_uuid();
  absent uuid := gen_random_uuid();
  guest_in_hold uuid := gen_random_uuid();
  guest_window_open uuid := gen_random_uuid();
  guest_expired uuid := gen_random_uuid();
  guest_leaver uuid := gen_random_uuid();
  watcher uuid := gen_random_uuid();
  viewer uuid := gen_random_uuid();
  claimant uuid := gen_random_uuid();
  checkpoint jsonb;
  receipt_of jsonb;
begin
  insert into auth.users (id) values (in_hold), (window_open), (expired), (leaver), (absent), (watcher), (viewer), (claimant);
  insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
    values (room, 'HELD01', 'invite-held01', 'spectate-held01', 8, 'remove_7s', 'starting', generation);
  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  checkpoint := jsonb_build_object('status', 'completed', 'winner', 1, 'moveHistory', '[]'::jsonb,
    'players', jsonb_build_array(
      jsonb_build_object('playerId', in_hold, 'teamId', 1, 'isBot', false),
      jsonb_build_object('playerId', window_open, 'teamId', 2, 'isBot', true),
      jsonb_build_object('playerId', expired, 'teamId', 1, 'isBot', true, 'botReplacedAt', 1),
      jsonb_build_object('playerId', leaver, 'teamId', 2, 'isBot', true, 'abandoned', true, 'movesBeforeAbandon', 0),
      jsonb_build_object('playerId', guest_in_hold, 'teamId', 1, 'isGuest', true, 'isBot', false),
      jsonb_build_object('playerId', guest_window_open, 'teamId', 2, 'isGuest', true, 'isBot', true),
      jsonb_build_object('playerId', guest_expired, 'teamId', 1, 'isGuest', true, 'isBot', true, 'botReplacedAt', 1),
      jsonb_build_object('playerId', guest_leaver, 'teamId', 2, 'isGuest', true, 'isBot', true, 'abandoned', true,
        'movesBeforeAbandon', 0),
      jsonb_build_object('playerId', absent, 'teamId', 1, 'isBot', true, 'botReplacedAt', 1, 'neverJoined', true),
      jsonb_build_object('playerId', 'bot_1700000000000_8', 'teamId', 1, 'isBot', true),
      jsonb_build_object('playerId', watcher, 'teamId', 0, 'role', 'spectator'),
      jsonb_build_object('playerId', viewer, 'teamId', 0, 'isSpectator', true)));
  perform public.complete_game_update(room, generation, 1, final_write, null, checkpoint, 'completed');
  perform public.complete_game_update(room, generation, 1, final_write, null, checkpoint, 'completed');

  assert public.reward_total(in_hold) = 1 and public.reward_total(window_open) = 1;
  assert public.reward_total(expired) = 1 and public.reward_total(leaver) = 1;
  assert public.reward_total(watcher) = 0 and public.reward_total(viewer) = 0;
  assert (select count(*) = 9 from public.reward_finishes where match_generation = generation);
  assert (select count(*) = 4 from public.reward_finishes where match_generation = generation
          and receipt is not null and credited_account is null and redeemed_by is null
          and seat_player_id in (guest_in_hold, guest_window_open, guest_expired, guest_leaver));
  -- Every account that came to the game gets its team's result, whoever controls the seat at the end.
  assert (select bool_and((games_completed,wins,losses) = (1,1,0)) and count(*) = 2
          from public.user_stats where user_id in (in_hold, expired));
  assert (select bool_and((games_completed,wins,losses) = (1,0,1)) and count(*) = 2
          from public.user_stats where user_id in (window_open, leaver));
  assert (select sum(games_completed) = 0 from public.user_stats where user_id in (absent, watcher, viewer));

  select jsonb_object_agg(seat_player_id, receipt) into receipt_of
    from public.reward_finishes where match_generation = generation and receipt is not null;
  assert (select (added, confirmed) = (0, 0) from public.claim_reward_finishes(leaver,
    array[(receipt_of->>guest_leaver::text)::uuid]));
  assert (select added = 0 from public.claim_reward_finishes(leaver, array[(receipt_of->>guest_leaver::text)::uuid]));
  assert public.reward_total(leaver) = 1;
  assert (select redeemed_by = leaver and credited_account is null from public.reward_finishes
          where receipt = (receipt_of->>guest_leaver::text)::uuid);

  assert (select added = 1 from public.claim_reward_finishes(claimant, array[(receipt_of->>guest_window_open::text)::uuid]));
  assert (select added = 0 from public.claim_reward_finishes(claimant,
    array[(receipt_of->>guest_expired::text)::uuid, (receipt_of->>guest_in_hold::text)::uuid]));
  assert (select added = 0 from public.claim_reward_finishes(claimant, array[(receipt_of->>guest_window_open::text)::uuid]));
  assert public.reward_total(claimant) = 1;
  assert (select count(*) = 3 from public.reward_finishes where match_generation = generation and redeemed_by = claimant);
  assert (select count(*) = 1 from public.reward_finishes where match_generation = generation and credited_account = claimant);
end $$;
rollback;

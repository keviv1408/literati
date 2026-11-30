\set ON_ERROR_STOP on
begin;

insert into public.rooms (code, invite_code, spectator_token, player_count, card_removal_variant, status)
values ('LATE01', 'invite-late', 'spectate-late', 6, 'remove_7s', 'starting');

do $$
declare
  final_snapshot jsonb := '{"status":"abandoned","lastMove":"All players disconnected"}';
begin
  update public.rooms set status = 'in_progress', game_state = '{"status":"active"}'
  where code = 'LATE01';
  assert found, 'the first game snapshot must be saved';

  update public.rooms set status = 'completed', game_state = '{"status":"completed"}'
  where code = 'LATE01';
  update public.rooms set status = 'starting' where code = 'LATE01' and status = 'completed';
  assert found, 'a completed game must still allow a rematch';
  update public.rooms set status = 'in_progress', game_state = '{"status":"active"}'
  where code = 'LATE01' and status = 'starting';
  assert found, 'the rematch must start normally';

  update public.rooms set status = 'abandoned', game_state = final_snapshot
  where code = 'LATE01' and status in ('in_progress', 'starting', 'waiting');
  assert found, 'the last reconnect window must close the room';

  -- A bot seat save can reach Postgres after the last reconnect window closes.
  update public.rooms set status = 'in_progress', game_state = '{"status":"active"}'
  where code = 'LATE01';
  assert not found, 'a delayed snapshot must not reopen an abandoned room';
  assert (select status = 'abandoned' and game_state = final_snapshot
          from public.rooms where code = 'LATE01'), 'recovery must see the final snapshot';
end $$;

rollback;

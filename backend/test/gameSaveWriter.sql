\set ON_ERROR_STOP on
begin;

insert into public.rooms (id, code, invite_code, spectator_token, player_count, card_removal_variant, status, game_start_id)
  values ('00000000-0000-4000-8000-000000000001', 'WRIT01', 'invite-writ01', 'spectate-writ01', 6, 'remove_7s',
          'starting', '00000000-0000-4000-8000-000000000002');
set local role literati_game_writer;

do $$
declare
  room uuid := '00000000-0000-4000-8000-000000000001';
  generation uuid := '00000000-0000-4000-8000-000000000002';
  last_write uuid := gen_random_uuid();
begin
  assert not has_column_privilege(current_user, 'public.rooms', 'invite_code', 'SELECT');
  assert not has_table_privilege(current_user, 'public.rooms', 'DELETE');
  assert not has_table_privilege(current_user, 'public.user_stats', 'UPDATE');
  assert not pg_has_role(current_user, 'service_role', 'MEMBER');

  perform public.save_game_update(room, generation, 0, gen_random_uuid(), null, '{"status":"active"}', 'in_progress');
  perform public.save_game_update(room, generation, 1, gen_random_uuid(), '{"moves":[]}', null, 'in_progress');
  assert exists (select room_id from public.game_updates where room_id = room);

  perform public.complete_game_update(room, generation, 2, last_write, null, '{"status":"completed"}', 'completed');
  perform public.complete_game_update(room, generation, 2, last_write, null, '{"status":"completed"}', 'completed');
  assert not exists (select room_id from public.game_updates where room_id = room);
  assert (select status = 'completed' and game_sequence = 2 from public.rooms where id = room);
end $$;

rollback;

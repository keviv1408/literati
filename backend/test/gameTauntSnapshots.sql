\set ON_ERROR_STOP on
begin;

do $$
begin
  assert not has_table_privilege('anon', 'public.game_taunt_snapshots', 'SELECT');
  assert not has_table_privilege('authenticated', 'public.game_taunt_snapshots', 'SELECT');
  assert not has_function_privilege('anon', 'public.capture_game_taunts(uuid,uuid,jsonb)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.capture_game_taunts(uuid,uuid,jsonb)', 'EXECUTE');
end $$;

set local role service_role;
do $$
declare
  room uuid := gen_random_uuid();
  opening uuid := gen_random_uuid();
  rematch uuid := gen_random_uuid();
  first_capture jsonb := '[{"playerId":"original"}]';
  next_capture jsonb := '[{"playerId":"rematch"}]';
begin
  insert into public.rooms (id, code, invite_code, player_count, card_removal_variant, status, game_generation)
    values (room, 'TAUNT1', left(room::text, 16), 6, 'remove_7s', 'in_progress', opening);
  assert public.capture_game_taunts(room, opening, first_capture) = first_capture;
  assert public.capture_game_taunts(room, opening, next_capture) = first_capture;

  update public.rooms set game_generation = rematch where id = room;
  assert public.capture_game_taunts(room, rematch, next_capture) = next_capture;
  assert public.capture_game_taunts(room, opening, first_capture) is null;
  assert (select count(*) = 1 from public.game_taunt_snapshots where room_id = room);
  assert (select generation = rematch and recordings = next_capture from public.game_taunt_snapshots where room_id = room);

  update public.rooms set status = 'completed' where id = room;
  assert public.capture_game_taunts(room, rematch, first_capture) is null;
  delete from public.rooms where id = room;
  assert public.capture_game_taunts(room, rematch, next_capture) is null;
  assert not exists (select from public.game_taunt_snapshots where room_id = room);
end $$;

rollback;

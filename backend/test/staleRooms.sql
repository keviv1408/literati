\set ON_ERROR_STOP on
begin;

do $$
begin
  -- An update would set updated_at to now(), so the ages go in with the rows.
  insert into public.rooms (code, invite_code, spectator_token, player_count, card_removal_variant, status, updated_at)
  select code, 'stale-' || code, 'spectate-' || code, 6, 'remove_7s', status::public.room_status, now() - age::interval
    from (values
      ('WAIT03', 'waiting', '3 hours'), ('WAIT23', 'waiting', '23 hours'), ('WAIT25', 'waiting', '25 hours'),
      ('STRT01', 'starting', '1 hour'), ('STRT03', 'starting', '3 hours'),
      ('PLAY01', 'in_progress', '1 hour'), ('PLAY03', 'in_progress', '3 hours'),
      ('DONE99', 'completed', '99 hours'), ('SHUT99', 'cancelled', '99 hours'), ('LEFT99', 'abandoned', '99 hours')
    ) room(code, status, age);

  assert public.mark_stale_games_abandoned('7200 seconds') = 3, 'one lobby and two games are stale';
  assert (select jsonb_object_agg(code, status) from public.rooms where invite_code like 'stale-%') = '{
    "WAIT03": "waiting", "WAIT23": "waiting", "WAIT25": "cancelled",
    "STRT01": "starting", "STRT03": "abandoned", "PLAY01": "in_progress", "PLAY03": "abandoned",
    "DONE99": "completed", "SHUT99": "cancelled", "LEFT99": "abandoned"}'::jsonb;
  assert public.mark_stale_games_abandoned() = 0;

  assert has_function_privilege('service_role', 'public.mark_stale_games_abandoned(interval)', 'execute');
  assert not has_function_privilege('anon', 'public.mark_stale_games_abandoned(interval)', 'execute')
     and not has_function_privilege('authenticated', 'public.mark_stale_games_abandoned(interval)', 'execute');
end $$;

rollback;

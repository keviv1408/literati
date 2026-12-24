\set ON_ERROR_STOP on
begin;

-- Supabase Auth deletes a user with its own role, which has no rights on rooms.
grant usage on schema auth to supabase_auth_admin;
grant select, delete on auth.users to supabase_auth_admin;

do $$
declare
  host uuid := gen_random_uuid();
  guest uuid := gen_random_uuid();
  live_room uuid;
  state public.room_status;
begin
  insert into auth.users (id) values (host);
  foreach state in array enum_range(null::public.room_status) loop
    insert into public.rooms (code, invite_code, spectator_token, host_user_id, player_count, card_removal_variant,
                              status, game_state)
    values (upper(left(state::text, 6)), 'host-' || left(state::text, 8), 'spectate-' || state, host, 6, 'remove_7s', state,
            jsonb_build_object('status', state, 'hostPlayerId', host,
              'players', jsonb_build_array(jsonb_build_object('playerId', host, 'teamId', 1))));
  end loop;
  insert into public.rooms (code, invite_code, spectator_token, host_guest_id, player_count, card_removal_variant, status)
  values ('GUEST1', 'host-guest', 'spectate-guest', guest, 6, 'remove_7s', 'waiting');

  set local role supabase_auth_admin;
  delete from auth.users where id = host;
  assert found, 'the account must be deleted';
  reset role;
  assert not exists (select from public.user_profiles where id = host)
     and not exists (select from public.user_stats where user_id = host), 'profile and stats must go with the account';

  assert (select count(*) = cardinality(enum_range(null::public.room_status))
            and bool_and(game_state->>'status' = status::text and host_user_id is null and host_guest_id is null
              and (game_state->>'hostPlayerId' = host::text) = (status in ('waiting', 'starting', 'in_progress')))
          from public.rooms where invite_code like 'host-%' and code <> 'GUEST1'), 'every room must stay without a host, and only an open one with the old ID';
  assert (select host_guest_id = guest from public.rooms where code = 'GUEST1');

  -- The others may still be playing in that room.
  update public.rooms set game_state = game_state || '{"lastMove":"later"}'
  where game_state->>'hostPlayerId' = host::text and status = 'in_progress' returning id into strict live_room;
  assert (select game_state->>'lastMove' = 'later' and host_user_id is null and host_guest_id is null
          from public.rooms where id = live_room);
end $$;

rollback;

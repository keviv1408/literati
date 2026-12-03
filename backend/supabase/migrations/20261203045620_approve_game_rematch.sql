create function public.approve_game_rematch(p_room_id uuid, p_round_id uuid, p_votes jsonb)
returns boolean
language sql security invoker set search_path = ''
as $$
  with approved as (
    update public.rooms
       set game_state = jsonb_set(game_state, '{rematchWindow,approvedVotes}', p_votes)
     where id = p_room_id and status = 'completed'
       and game_state->'rematchWindow'->>'roundId' = p_round_id::text
     returning id
  )
  select exists (select from approved);
$$;

revoke all on function public.approve_game_rematch(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.approve_game_rematch(uuid, uuid, jsonb) to service_role;

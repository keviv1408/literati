create function public.complete_game_update(
  p_room_id uuid, p_generation uuid, p_sequence integer, p_write_id uuid,
  p_event jsonb, p_checkpoint jsonb, p_status public.room_status
) returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  previous_status public.room_status;
  result record;
begin
  if p_status is distinct from 'completed'::public.room_status then
    raise exception 'Expected a completed game';
  end if;
  select status into strict previous_status from public.rooms where id = p_room_id for update;
  perform public.save_game_update(p_room_id, p_generation, p_sequence, p_write_id, p_event, p_checkpoint, p_status);
  if previous_status = 'completed' then return; end if;

  -- The room lock covers both the terminal checkpoint and every player's totals on retry.
  for result in
    select (seat->>'playerId')::uuid as user_id, (seat->>'teamId')::integer as team_id,
           count(move) filter (where (move->>'correct')::boolean)::integer as correct,
           count(move) filter (where not coalesce((move->>'correct')::boolean, false))::integer as incorrect
      from jsonb_array_elements(p_checkpoint->'players') seat
      left join jsonb_array_elements(p_checkpoint->'moveHistory') move
        on move->>'type' = 'declaration' and move->>'declarerId' = seat->>'playerId'
      where not coalesce((seat->>'isBot')::boolean, false)
        and not coalesce((seat->>'isGuest')::boolean, false)
      group by user_id, team_id order by user_id
  loop
    begin
      perform public.increment_user_stats(
        result.user_id, 1, 1,
        coalesce((result.team_id = (p_checkpoint->>'winner')::integer)::integer, 0),
        coalesce((result.team_id <> (p_checkpoint->>'winner')::integer)::integer, 0),
        result.correct, result.incorrect, result.correct + result.incorrect
      );
    exception when foreign_key_violation then
      -- A seated account may have been deleted before the last declaration.
      null;
    end;
  end loop;
end;
$$;

revoke all on function public.complete_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status)
  from public, anon, authenticated;
grant execute on function public.complete_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status)
  to service_role;

create function public.close_game_rematch(p_room_id uuid, p_round_id uuid)
returns boolean
language sql security invoker set search_path = ''
as $$
  with closed as (
    update public.rooms set game_state = game_state - 'rematchWindow'
      where id = p_room_id and status = 'completed'
        and game_state->'rematchWindow'->>'roundId' = p_round_id::text
      returning id
  )
  select exists (select from closed);
$$;

revoke all on function public.close_game_rematch(uuid, uuid) from public, anon, authenticated;
grant execute on function public.close_game_rematch(uuid, uuid) to service_role;

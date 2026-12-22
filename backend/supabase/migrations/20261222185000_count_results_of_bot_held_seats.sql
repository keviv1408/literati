-- A signed-in player whose phone slept through the last move got no win or loss in My stats.
-- A player who never came to the game, such as a rematch dealt without them, still gets none.
create or replace function public.complete_game_update(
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

  -- A seat keeps its owner's ID while a bot plays it; real bots have non-UUID IDs.
  insert into public.reward_finishes(match_generation, seat_player_id, receipt, credited_account)
    select p_generation, owner.id,
           case when owner.guest then gen_random_uuid() end,
           case when not owner.guest then owner.id end
      from jsonb_array_elements(p_checkpoint->'players') seat
      cross join lateral (
        select case when seat->>'playerId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    then (seat->>'playerId')::uuid end as id,
               coalesce((seat->>'isGuest')::boolean, false) as guest
      ) owner
      where owner.id is not null
        and seat->>'role' is distinct from 'spectator'
        and seat->>'isSpectator' is distinct from 'true';

  -- The room lock covers both the terminal checkpoint and every player's totals on retry.
  for result in
    select owner.id as user_id, (seat->>'teamId')::integer as team_id,
           count(move) filter (where (move->>'correct')::boolean)::integer as correct,
           count(move) filter (where not coalesce((move->>'correct')::boolean, false))::integer as incorrect
      from jsonb_array_elements(p_checkpoint->'players') seat
      cross join lateral (
        select case when seat->>'playerId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    then (seat->>'playerId')::uuid end as id,
               coalesce((seat->>'isGuest')::boolean, false) as guest
      ) owner
      left join jsonb_array_elements(p_checkpoint->'moveHistory') with ordinality as history(move, move_number)
        on move->>'type' = 'declaration' and move->>'declarerId' = seat->>'playerId'
        and (not coalesce((seat->>'abandoned')::boolean, false)
             or move_number <= (seat->>'movesBeforeAbandon')::integer)
      where owner.id is not null and not owner.guest
        and not coalesce((seat->>'neverJoined')::boolean, false)
        and seat->>'role' is distinct from 'spectator'
        and seat->>'isSpectator' is distinct from 'true'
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

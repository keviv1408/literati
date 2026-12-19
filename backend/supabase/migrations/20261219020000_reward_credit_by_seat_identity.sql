begin;

-- Hold finish and stats writes so every total is captured and switched in one step.
lock table public.reward_finishes, public.user_stats in share mode;

create table public.reward_baselines (
  account_id uuid primary key references auth.users on delete cascade,
  games integer not null
);
alter table public.reward_baselines enable row level security;
revoke all on public.reward_baselines from public, anon, authenticated;
grant select on public.reward_baselines to service_role;

-- Credit that the ledger cannot explain: games from before it and abandoned results counted only in stats.
insert into public.reward_baselines (account_id, games)
  select id, games from (
    select u.id, coalesce(s.games_completed, 0) - (
             select count(*) from public.reward_finishes f where f.credited_account = u.id and f.receipt is null
           )::integer as games
      from auth.users u left join public.user_stats s on s.user_id = u.id
  ) totals
  where games <> 0;

create or replace function public.reward_total(owner uuid) returns bigint
language sql stable set search_path='' as $$
  select coalesce((select games from public.reward_baselines where account_id=owner),0)
    + (select count(*) from public.reward_finishes where credited_account=owner);
$$;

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
    select (seat->>'playerId')::uuid as user_id, (seat->>'teamId')::integer as team_id,
           count(move) filter (where (move->>'correct')::boolean)::integer as correct,
           count(move) filter (where not coalesce((move->>'correct')::boolean, false))::integer as incorrect
      from jsonb_array_elements(p_checkpoint->'players') seat
      left join jsonb_array_elements(p_checkpoint->'moveHistory') with ordinality as history(move, move_number)
        on move->>'type' = 'declaration' and move->>'declarerId' = seat->>'playerId'
        and (not coalesce((seat->>'abandoned')::boolean, false)
             or move_number <= (seat->>'movesBeforeAbandon')::integer)
      where (not coalesce((seat->>'isBot')::boolean, false) or (seat->>'abandoned')::boolean)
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

commit;

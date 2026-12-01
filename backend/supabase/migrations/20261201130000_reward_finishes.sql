create table public.reward_finishes (
  match_generation uuid not null,
  seat_player_id uuid not null,
  receipt uuid unique,
  credited_account uuid,
  redeemed_by uuid,
  primary key (match_generation, seat_player_id),
  unique (credited_account, match_generation)
);
alter table public.reward_finishes enable row level security;
revoke all on public.reward_finishes from public, anon, authenticated;
grant insert on public.reward_finishes to literati_game_writer;
create policy writer_insert_finishes on public.reward_finishes for insert to literati_game_writer with check (true);
grant select, insert, update on public.reward_finishes to service_role;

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

  insert into public.reward_finishes(match_generation, seat_player_id, receipt, credited_account)
    select p_generation, (seat->>'playerId')::uuid,
           case when (seat->>'isGuest')::boolean then gen_random_uuid() end,
           case when not coalesce((seat->>'isGuest')::boolean, false) then (seat->>'playerId')::uuid end
      from jsonb_array_elements(p_checkpoint->'players') seat
      where not coalesce((seat->>'isBot')::boolean, false);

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

create function public.claim_reward_finishes(account_id uuid, receipts uuid[])
returns table(settled uuid[], added integer, confirmed integer)
language plpgsql security invoker set search_path = ''
as $$
declare
  finish record;
begin
  perform pg_advisory_xact_lock(hashtextextended(account_id::text, 0));
  settled := array[]::uuid[];
  added := 0;
  confirmed := 0;
  for finish in select f.* from public.reward_finishes f
    where f.receipt = any(receipts) order by f.receipt for update
  loop
    settled := array_append(settled, finish.receipt);
    if finish.redeemed_by is not null then
      if finish.credited_account = account_id then confirmed := confirmed + 1; end if;
      continue;
    end if;
    update public.reward_finishes set redeemed_by = account_id where receipt = finish.receipt;
    if not exists (
      select from public.reward_finishes where credited_account = account_id and match_generation = finish.match_generation
    ) then
      update public.reward_finishes set credited_account = account_id where receipt = finish.receipt;
      added := added + 1;
      confirmed := confirmed + 1;
    end if;
  end loop;
  return next;
end;
$$;
revoke all on function public.claim_reward_finishes(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.claim_reward_finishes(uuid, uuid[]) to service_role;

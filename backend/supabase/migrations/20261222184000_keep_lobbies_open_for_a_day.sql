-- A lobby made in the afternoon was gone by the evening, and its invite link said the game had ended.
create or replace function public.mark_stale_games_abandoned(stale_after interval default '2 hours')
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  updated_count integer;
begin
  update public.rooms
  set    status = (case when status = 'waiting' then 'cancelled' else 'abandoned' end)::public.room_status
  where  (status in ('in_progress', 'starting') and updated_at < now() - stale_after)
     or  (status = 'waiting' and updated_at < now() - interval '24 hours');

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

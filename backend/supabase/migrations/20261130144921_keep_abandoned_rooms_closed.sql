create function public.skip_abandoned_room_reopen()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- A late game save must preserve both the closed status and its final snapshot.
  return null;
end;
$$;

create trigger keep_abandoned_room_closed
before update of status on public.rooms
for each row
when (old.status = 'abandoned' and new.status <> 'abandoned')
execute function public.skip_abandoned_room_reopen();

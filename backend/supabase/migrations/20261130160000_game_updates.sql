alter table public.rooms
  add column game_start_id uuid,
  add column game_generation uuid,
  add column game_sequence integer not null default 0,
  add column checkpoint_sequence integer not null default 0,
  add column game_write_id uuid;

create table public.game_updates (
  room_id uuid not null references public.rooms(id) on delete cascade,
  sequence integer not null check (sequence > 0),
  event jsonb not null,
  primary key (room_id, sequence)
);

alter table public.game_updates enable row level security;
revoke all on public.game_updates from public, anon, authenticated;
grant select, insert, delete on public.game_updates to service_role;

create function public.save_game_update(
  p_room_id uuid, p_generation uuid, p_sequence integer, p_write_id uuid,
  p_event jsonb, p_checkpoint jsonb, p_status public.room_status
) returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  room record;
begin
  if p_generation is null or p_sequence is null or p_sequence < 0 or p_write_id is null
     or p_status is null or p_status not in ('in_progress', 'completed', 'abandoned')
     or (p_event is null) = (p_checkpoint is null)
     or (p_status <> 'in_progress' and p_checkpoint is null)
  then
    raise exception 'Invalid game update';
  end if;

  select r.status, r.game_start_id, r.game_generation, r.game_sequence,
         r.game_write_id, r.game_state is not null as has_snapshot
    into strict room from public.rooms r where id = p_room_id for update;

  if room.game_generation = p_generation and room.game_sequence = p_sequence
     and room.game_write_id = p_write_id and room.status = p_status then
    return;
  end if;

  if p_sequence = 0 then
    if room.status <> 'starting' or room.game_start_id is distinct from p_generation
       or room.game_generation is not distinct from p_generation or p_checkpoint is null
       or p_status <> 'in_progress' then
      raise exception 'Game start claim has changed';
    end if;
  else
    if room.status <> 'in_progress' or room.game_sequence + 1 <> p_sequence then
      raise exception 'Game update is out of order or the room is closed';
    end if;
    if room.game_generation is null then
      -- Old snapshots have no generation until their first journal checkpoint.
      if p_generation <> p_room_id or not room.has_snapshot or p_checkpoint is null then
        raise exception 'Game update does not match the legacy snapshot';
      end if;
    elsif room.game_generation <> p_generation then
      raise exception 'Game generation has changed';
    end if;
  end if;

  if p_checkpoint is not null then
    if (p_checkpoint->>'status') is distinct from
       (case when p_status = 'in_progress' then 'active' else p_status::text end) then
      raise exception 'Checkpoint status does not match the room';
    end if;
    update public.rooms set
      game_state = p_checkpoint, status = p_status,
      game_generation = p_generation, game_start_id = null,
      checkpoint_sequence = p_sequence, game_sequence = p_sequence, game_write_id = p_write_id
    where id = p_room_id;
    delete from public.game_updates where room_id = p_room_id;
  else
    insert into public.game_updates (room_id, sequence, event) values (p_room_id, p_sequence, p_event);
    update public.rooms set game_sequence = p_sequence, game_write_id = p_write_id where id = p_room_id;
  end if;
end;
$$;

revoke all on function public.save_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status)
  from public, anon, authenticated;
grant execute on function public.save_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status)
  to service_role;

begin;

-- A foreign key on rooms would hold a key-share lock against the gameplay writer's FOR UPDATE.
create table public.game_taunt_snapshots (
  room_id uuid primary key,
  generation uuid not null,
  recordings jsonb not null check (jsonb_typeof(recordings) = 'array')
);

alter table public.game_taunt_snapshots enable row level security;
revoke all on public.game_taunt_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.game_taunt_snapshots to service_role;

create function public.capture_game_taunts(p_room_id uuid, p_generation uuid, p_recordings jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  captured jsonb;
begin
  -- Only competing captures and room deletion need to wait for this snapshot.
  perform pg_advisory_xact_lock(hashtextextended('game_taunts:' || p_room_id::text, 0));
  if not exists (select from public.rooms where id = p_room_id and game_generation = p_generation and status = 'in_progress') then
    return null;
  end if;

  select recordings into captured from public.game_taunt_snapshots
   where room_id = p_room_id and generation = p_generation;
  if found then return captured; end if;

  insert into public.game_taunt_snapshots (room_id, generation, recordings)
    values (p_room_id, p_generation, p_recordings)
    on conflict (room_id) do update set generation = excluded.generation, recordings = excluded.recordings;
  return p_recordings;
end $$;

revoke all on function public.capture_game_taunts(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.capture_game_taunts(uuid, uuid, jsonb) to service_role;

create function public.delete_room_taunts() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('game_taunts:' || old.id::text, 0));
  delete from public.game_taunt_snapshots where room_id = old.id;
  return old;
end $$;
revoke all on function public.delete_room_taunts() from public, anon, authenticated;
create trigger delete_room_taunts after delete on public.rooms
  for each row execute function public.delete_room_taunts();

commit;

create function public.sync_abandoned_game_host()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  successor jsonb;
  successor_id uuid;
begin
  select seat into strict successor
    from jsonb_array_elements(new.game_state->'players') seat
    where seat->>'playerId' = new.game_state->>'hostPlayerId'
      and not coalesce((seat->>'abandoned')::boolean, false);
  successor_id := (successor->>'playerId')::uuid;
  if (successor->>'isGuest')::boolean then
    new.host_guest_id := successor_id;
    new.host_user_id := null;
  else
    new.host_user_id := successor_id;
    new.host_guest_id := null;
  end if;
  return new;
end;
$$;
revoke all on function public.sync_abandoned_game_host() from public, anon, authenticated;

create trigger sync_abandoned_game_host before update of game_state on public.rooms
for each row when (
  old.status = 'in_progress' and new.status = 'in_progress'
  and new.game_state->>'hostPlayerId' is not null
  and coalesce(old.host_user_id, old.host_guest_id)::text is distinct from new.game_state->>'hostPlayerId'
  and new.game_state->'players' @> jsonb_build_array(jsonb_build_object(
    'playerId', coalesce(old.host_user_id, old.host_guest_id), 'abandoned', true))
) execute function public.sync_abandoned_game_host();

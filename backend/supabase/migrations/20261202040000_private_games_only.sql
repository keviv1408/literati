begin;

alter table public.rooms
  alter column spectator_token drop not null,
  add column legacy_public_code boolean not null default false;

-- Revoking old tokens must preserve the timestamps used by the abandoned-game sweep.
alter table public.rooms disable trigger rooms_updated_at;
update public.rooms
set spectator_token = null,
    legacy_public_code = is_matchmaking or status in ('in_progress', 'completed') or game_generation is not null,
    status = case when status = 'waiting' and (is_matchmaking or game_generation is not null)
                  then 'cancelled' else status end;
alter table public.rooms enable trigger rooms_updated_at;

commit;

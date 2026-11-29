alter table public.rooms
  add column memory_hints_enabled boolean not null default true;

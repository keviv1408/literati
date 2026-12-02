alter table public.rooms
  add column voice_enabled boolean not null default false;

alter table public.voice_windows
  drop constraint voice_windows_room_code_check,
  add constraint voice_windows_room_code_check check (room_code ~ '^[A-Z0-9]{6}(-[0-9a-f]{32})?$');

insert into public.reward_catalog (id, kind, games) values
  ('museum-of-small-disasters', 'deck', 25),
  ('avatar-15', 'avatar', 40),
  ('one-square-of-garden', 'deck', 50),
  ('avatar-16', 'avatar', 60);

alter table public.user_taunts drop constraint user_taunts_avatar_id_check,
  add constraint user_taunts_avatar_id_check check (avatar_id ~ '^avatar-([1-9]|1[0-6])$');

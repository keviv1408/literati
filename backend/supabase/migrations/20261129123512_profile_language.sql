alter table public.user_profiles
  add column default_language text
  check (default_language in ('en', 'ja', 'fr', 'es', 'pt-BR'));

grant update (display_name, avatar_id, default_language) on public.user_profiles to authenticated;

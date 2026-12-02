begin;
insert into auth.users (id, email, raw_user_meta_data) values
  ('c6060000-0000-4000-8000-000000000001', 'private-prefix@example.test', '{"full_name":"Private Full Name","avatar_id":"avatar-4"}'),
  ('c6060000-0000-4000-8000-000000000002', 'another-prefix@example.test', '{}');
update public.user_stats set games_completed = 6, games_played = 6, wins = 4, losses = 2
where user_id = 'c6060000-0000-4000-8000-000000000001';

set local role anon;
do $$
begin
  begin
    perform display_name from public.user_profiles;
    raise exception 'Anonymous profile read succeeded';
  exception when insufficient_privilege then null;
  end;
  begin
    perform wins from public.user_stats;
    raise exception 'Anonymous stats read succeeded';
  exception when insufficient_privilege then null;
  end;
  assert not has_function_privilege(current_user, 'public.leaderboard_entries()', 'execute');
end;
$$;

set local role authenticated;
set local request.jwt.claim.sub = 'c6060000-0000-4000-8000-000000000001';
do $$
begin
  assert (select count(id) = 1 and bool_and(id = auth.uid()) from public.user_profiles);
  assert (select count(user_id) = 1 and bool_and(wins = 4) from public.user_stats);
  assert (select display_name ~ '^Player-[0-9a-f]{8}$' and nickname_suggestion = display_name
                 and avatar_id = 'avatar-4' from public.user_profiles where id = auth.uid());
  update public.user_profiles set default_language = 'fr' where id = auth.uid();
  assert (select nickname_suggestion is not null from public.user_profiles where id = auth.uid());
  update public.user_profiles set display_name = 'Six of Stars' where id = auth.uid();
  assert (select nickname_suggestion is null and display_name = 'Six of Stars'
                 and default_language = 'fr' from public.user_profiles where id = auth.uid());
  assert not has_function_privilege(current_user, 'public.leaderboard_entries()', 'execute');
end;
$$;

set local request.jwt.claim.sub = 'c6060000-0000-4000-8000-000000000002';
do $$
begin
  assert (select count(id) = 1 and bool_and(id = auth.uid()) from public.user_profiles);
  assert (select count(user_id) = 1 and bool_and(wins = 0) from public.user_stats);
  assert (select display_name ~ '^Player-[0-9a-f]{8}$' from public.user_profiles where id = auth.uid());
  update public.user_profiles set display_name = 'Other' where id <> auth.uid();
  assert not found;
end;
$$;

set local role service_role;
do $$
begin
  assert exists(select from public.leaderboard_entries() where display_name = 'Six of Stars'
                and avatar_id = 'avatar-4' and wins = 4 and losses = 2 and games_completed = 6);
end;
$$;
rollback;

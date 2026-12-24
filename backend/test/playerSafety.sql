\set ON_ERROR_STOP on
begin;

do $$
declare
  safety_tables constant text[] := array['player_blocks', 'player_restrictions', 'removed_lines', 'room_players',
    'room_voice_sessions', 'room_lines', 'player_reports', 'moderators', 'moderator_log', 'report_alerts'];
  attempts text[] := array[
    'select age_group from public.user_profiles',
    'insert into public.user_profiles (age_group) values (''adult'')',
    'update public.user_profiles set age_group = ''adult''',
    'select public.player_safety(null)',
    'select public.save_safety_answer(null, null, null)',
    'select public.merge_guest_safety(null, null)',
    'select public.record_room_players(null, null, null)',
    'select public.capture_game_taunts(null, null, null)',
    'select public.submit_player_report(null)',
    'select public.apply_moderation(null, null, null, null, null)',
    'select public.claim_report_alert()',
    'select public.finish_report_alert(null)',
    'select public.purge_player_safety()',
    'select public.forget_deleted_player()',
    'select public.leaderboard_entries()'];
  safety_table text;
  attempt text;
  browser_role text;
  answer_column text;
begin
  foreach safety_table in array safety_tables loop
    assert (select relrowsecurity from pg_class where oid = format('public.%I', safety_table)::regclass),
      safety_table || ' needs row level security';
    attempts := attempts || array[
      format('select from public.%I', safety_table),
      format('insert into public.%I default values', safety_table),
      format('update public.%I set %I = null', safety_table,
        (select attname from pg_attribute where attrelid = format('public.%I', safety_table)::regclass and attnum = 1)),
      format('delete from public.%I', safety_table)];
  end loop;

  foreach browser_role in array array['anon', 'authenticated'] loop
    foreach attempt in array attempts loop
      begin
        execute format('set local role %I', browser_role);
        execute attempt;
        raise exception '% may run: %', browser_role, attempt;
      exception when insufficient_privilege then
        assert starts_with(sqlerrm, 'permission denied for ' || case when attempt like 'select public.%' then 'function' else 'table' end),
          format('%s, %s: %s', browser_role, attempt, sqlerrm);
      end;
    end loop;
    foreach answer_column in array array['age_group', 'rules_version', 'rules_agreed_at', 'age_answered_at'] loop
      assert not has_column_privilege(browser_role, 'public.user_profiles', answer_column, 'select, insert, update'),
        format('%s must have no rights on %s', browser_role, answer_column);
    end loop;
  end loop;
end $$;

create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin
  execute statement;
  return null;
exception when others then return sqlstate;
end $$;

create function pg_temp.save_line(owner uuid, avatar text, words text) returns uuid language plpgsql as $$
declare
  line uuid := gen_random_uuid();
begin
  assert public.begin_taunt_save(owner, 'given', 0, words, avatar, line)->>'status' = 'reserved';
  assert public.complete_taunt_save(owner, 'given', 0, words, avatar, owner || '/' || line || '.wav', line)->>'status' = 'saved';
  return line;
end $$;

create function pg_temp.game_line(owner uuid, line uuid, words text, avatar text) returns jsonb language sql as $$
  select jsonb_build_object('text', words, 'avatarId', avatar,
    'audioUrl', 'https://clips.test/storage/v1/object/public/custom-taunts/' || owner || '/' || line || '.wav')
$$;

-- 1 moderates, 2 is reported, 3 and 4 play along, 5 deletes the account at the end.
insert into auth.users (id) select format('5afe0000-0000-4000-8000-00000000000%s', n)::uuid from generate_series(1, 5) as n;
insert into public.moderators (user_id) values ('5afe0000-0000-4000-8000-000000000001');
update public.user_stats as stats
  set games_completed = given.games, games_played = given.games, wins = given.wins, losses = given.games - given.wins
  from (values (1, 4, 4), (2, 5, 4), (3, 6, 4), (4, 5, 4), (5, 5, 5)) as given(n, games, wins)
  where stats.user_id = format('5afe0000-0000-4000-8000-00000000000%s', given.n)::uuid;

set local role service_role;

do $$
begin
  assert (select jsonb_object_agg(proname, pg_get_function_arguments(oid)) from pg_proc where pronamespace = 'public'::regnamespace
      and proname in ('player_safety', 'save_safety_answer', 'merge_guest_safety', 'record_room_players', 'capture_game_taunts',
        'submit_player_report', 'apply_moderation', 'claim_report_alert', 'finish_report_alert', 'purge_player_safety'))
    = '{"player_safety": "p_player_ids uuid[]",
        "save_safety_answer": "p_user_id uuid, p_age_group text, p_rules_version integer",
        "merge_guest_safety": "p_guest_id uuid, p_account_id uuid",
        "record_room_players": "p_room_id uuid, p_room_code text, p_players jsonb",
        "capture_game_taunts": "p_room_id uuid, p_generation uuid, p_recordings jsonb",
        "submit_player_report": "p_report jsonb",
        "apply_moderation": "p_moderator uuid, p_player uuid, p_action text, p_note text, p_options jsonb",
        "claim_report_alert": "", "finish_report_alert": "p_error text", "purge_player_safety": ""}',
    'the backend passes arguments by name';
  assert pg_get_function_result('public.leaderboard_entries()'::regprocedure) =
    'TABLE(display_name character varying, avatar_id character varying, wins integer, losses integer, games_completed integer, user_id uuid)',
    'the leaderboard keeps its columns and adds the player';
  assert (select array_agg(right(entry.user_id::text, 1) order by entry.place) = array['5', '3', '2', '4']
      and bool_and((entry.display_name, entry.avatar_id) = (select p.display_name, p.avatar_id from public.user_profiles p where p.id = entry.user_id))
    from public.leaderboard_entries() with ordinality as entry(display_name, avatar_id, wins, losses, games_completed, user_id, place)
    where entry.user_id::text like '5afe0000-%'), 'the leaderboard keeps its rows and their order';
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  stranger constant uuid := gen_random_uuid();
  line constant uuid := gen_random_uuid();
  nothing constant jsonb := '{"ageGroup": null, "rulesVersion": null, "answeredAt": null, "restrictions": [],
    "removedNames": [], "removedLines": [], "blocked": []}';
  safety jsonb;
begin
  assert public.player_safety(array[stranger, null]) = jsonb_build_object(stranger, nothing), 'an unknown player has an empty entry';
  assert public.player_safety('{}') = '{}' and public.player_safety(null) = '{}', 'no players, no entries';

  insert into public.player_restrictions (player_id, kind, name_key, expires_at, lifted_at, lifted_by, created_by) values
    (player, 'suspended', null, now() - interval '1 second', null, null, moderator),
    (player, 'voice', null, null, now(), moderator, moderator),
    (player, 'lines', null, null, null, null, moderator),
    (player, 'lines', null, now() + interval '7 days', null, null, moderator),
    (player, 'name', 'rude', null, null, null, moderator),
    (player, 'name', 'allowed again', null, now(), moderator, moderator),
    (friend, 'voice', null, null, null, null, moderator);
  insert into public.removed_lines (line_id, user_id, text_key, audio_path, removed_by)
    values (line, player, 'rude line', player || '/' || line || '.wav', moderator);
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (player, friend, false, 'Fran');

  safety := public.player_safety(array[player, stranger, friend, player]);
  assert (select count(*) = 3 from jsonb_object_keys(safety)), 'every player asked for has one entry';
  assert safety->stranger::text = nothing;
  assert (select jsonb_agg(entry - 'id') from jsonb_array_elements(safety->player::text->'restrictions') as entry)
    = jsonb_build_array(jsonb_build_object('kind', 'lines', 'expiresAt', now() + interval '7 days'),
        jsonb_build_object('kind', 'lines', 'expiresAt', null)), 'only active restrictions are listed, the longest one last';
  assert (select count(*) = 2 from public.player_restrictions as held
    join jsonb_array_elements(safety->player::text->'restrictions') as entry on held.id = (entry->>'id')::uuid
    where held.player_id = player and held.kind = 'lines');
  assert safety->player::text->'removedNames' = '["rude"]', 'a removed name is no other restriction';
  assert safety->player::text->'removedLines' = jsonb_build_array(jsonb_build_object('lineId', line, 'textKey', 'rude line'));
  assert safety->player::text->'blocked' = jsonb_build_array(friend) and safety->friend::text->'blocked' = '[]',
    'a player''s entry lists whom they blocked';

  assert pg_temp.error_of(format('insert into public.player_restrictions (player_id, kind, created_by) values (%L, ''name'', %L)',
    player, moderator)) = '23514', 'a name restriction needs a name';
  assert pg_temp.error_of(format('insert into public.player_restrictions (player_id, kind, name_key, created_by) values (%L, ''voice'', ''rude'', %L)',
    player, moderator)) = '23514', 'only a name restriction has a name';
  assert pg_temp.error_of(format('update public.removed_lines set slot = 0 where line_id = %L', line)) = '23514',
    'a removed line has a whole place or none';
  assert pg_temp.error_of(format('insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (%1$L, %1$L, false, ''Me'')',
    player)) = '23514', 'nobody blocks themselves';
  delete from public.player_restrictions;
  delete from public.removed_lines;
  delete from public.player_blocks;
end $$;

do $$
declare
  child constant uuid := '5afe0000-0000-4000-8000-000000000002';
  teen constant uuid := '5afe0000-0000-4000-8000-000000000003';
  answer jsonb;
begin
  answer := public.save_safety_answer(child, 'under_13', 1);
  assert answer = jsonb_build_object('ageGroup', 'under_13', 'rulesVersion', 1, 'answeredAt', now()), 'a first answer is saved';
  assert public.save_safety_answer(child, 'adult', 2) = answer, 'a saved under 13 answer stays as it is';
  update public.user_profiles set age_answered_at = now() - interval '2 years' where id = child;
  assert public.save_safety_answer(child, 'adult', 2)->>'ageGroup' = 'under_13', 'and it does not run out';

  perform public.save_safety_answer(teen, '13_to_17', 2);
  assert public.save_safety_answer(teen, 'adult', 1)
    = jsonb_build_object('ageGroup', '13_to_17', 'rulesVersion', 2, 'answeredAt', now()), 'a teen answer stays, and so do newer rules';
  update public.user_profiles set age_answered_at = now() - interval '364 days', rules_agreed_at = now() - interval '364 days' where id = teen;
  assert public.save_safety_answer(teen, 'adult', 3)
    = jsonb_build_object('ageGroup', '13_to_17', 'rulesVersion', 3, 'answeredAt', now() - interval '364 days'), 'new rules do not renew the age answer';
  assert (select rules_agreed_at = now() from public.user_profiles where id = teen);
  update public.user_profiles set age_answered_at = now() - interval '366 days' where id = teen;
  assert public.save_safety_answer(teen, 'adult', 3)
    = jsonb_build_object('ageGroup', 'adult', 'rulesVersion', 3, 'answeredAt', now()), 'a teen may answer again after a year';
  assert public.save_safety_answer(teen, '13_to_17', 3)->>'ageGroup' = 'adult', 'an adult answer stays';
  assert public.player_safety(array[teen])->teen::text @> jsonb_build_object('ageGroup', 'adult', 'rulesVersion', 3, 'answeredAt', now());

  assert pg_temp.error_of(format('select public.save_safety_answer(%L, ''15'', 1)', teen)) = '22023';
  assert pg_temp.error_of(format('select public.save_safety_answer(%L, null, 1)', teen)) = '22023';
  assert pg_temp.error_of(format('select public.save_safety_answer(%L, ''adult'', null)', teen)) = '22023';
  assert pg_temp.error_of(format('select public.save_safety_answer(%L, ''adult'', 1)', gen_random_uuid())) = 'P0002', 'an answer needs an account';
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  other_guest constant uuid := gen_random_uuid();
  stranger constant uuid := gen_random_uuid();
begin
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name, created_at) values
    (guest, friend, true, 'Fran', now() - interval '3 days'),
    (guest, account, true, 'Me', now()),
    (guest, stranger, true, 'New name', now()),
    (account, stranger, false, 'Old name', now() - interval '9 days'),
    (account, guest, false, 'My guest', now()),
    (friend, guest, false, 'Gus', now() - interval '3 days'),
    (other_guest, guest, true, 'Gus', now());
  -- Each row of the account differs from rows of the guest in one part only, so none of them is a copy.
  insert into public.player_restrictions (player_id, kind, name_key, expires_at, lifted_at, created_at, created_by) values
    (guest, 'voice', null, null, null, now(), moderator),
    (guest, 'suspended', null, now() + interval '1 day', null, now() - interval '2 days', moderator),
    (guest, 'suspended', null, now() + interval '30 days', null, now(), moderator),
    (guest, 'lines', null, now() - interval '1 day', null, now(), moderator),
    (guest, 'lines', null, null, now(), now(), moderator),
    (guest, 'name', 'rude', null, null, now() - interval '2 days', moderator),
    (guest, 'name', 'already removed', null, null, now(), moderator),
    (account, 'voice', null, now() - interval '1 day', null, now() - interval '2 days', moderator),
    (account, 'suspended', null, null, now(), now(), friend),
    (account, 'name', 'already removed', null, null, now() - interval '2 days', moderator);

  for run in 1..2 loop
    perform public.merge_guest_safety(guest, account);
    assert (select jsonb_object_agg(blocker_id || ' ' || blocked_id, known_name || ' ' || blocker_is_guest) from public.player_blocks)
      = jsonb_build_object(account || ' ' || friend, 'Fran false', account || ' ' || stranger, 'Old name false',
          account || ' ' || guest, 'My guest false', friend || ' ' || guest, 'Gus false', friend || ' ' || account, 'Gus false',
          other_guest || ' ' || guest, 'Gus true', other_guest || ' ' || account, 'Gus true',
          guest || ' ' || friend, 'Fran true', guest || ' ' || account, 'Me true', guest || ' ' || stranger, 'New name true'),
      'blocks by the guest and against the guest are copied, nobody blocks themselves, run ' || run;
    assert (select count(*) = 2 from public.player_blocks where created_at = now() - interval '3 days'
      and (blocker_id, blocked_id) in ((account, friend), (friend, account))), 'a copy keeps the date';
    assert (select jsonb_agg(jsonb_build_array(kind, name_key, expires_at, created_at, created_by) order by kind, name_key, created_at)
        from public.player_restrictions where player_id = account and lifted_at is null and (expires_at is null or expires_at > now()))
      = jsonb_build_array(
          jsonb_build_array('name', 'already removed', null, now() - interval '2 days', moderator),
          jsonb_build_array('name', 'already removed', null, now(), moderator),
          jsonb_build_array('name', 'rude', null, now() - interval '2 days', moderator),
          jsonb_build_array('suspended', null, now() + interval '1 day', now() - interval '2 days', moderator),
          jsonb_build_array('suspended', null, now() + interval '30 days', now(), moderator),
          jsonb_build_array('voice', null, null, now(), moderator)),
      'each active restriction is copied once, with its origin, run ' || run;
    assert (select count(*) = 8 from public.player_restrictions where player_id = account);
    assert (select count(*) = 7 from public.player_restrictions where player_id = guest), 'the guest keeps theirs';
    assert public.player_safety(array[account])->account::text->'removedNames' = '["already removed", "rude"]', 'a name removed twice is listed once';
  end loop;
  assert pg_temp.error_of(format('select public.merge_guest_safety(%1$L, %1$L)', account)) = '22023', 'an account does not merge into itself';
  assert (select count(*) = 3 from public.player_blocks where blocker_id = account);
  delete from public.player_blocks;
  delete from public.player_restrictions;
end $$;

do $$
declare
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  stranger constant uuid := gen_random_uuid();
  second_account constant uuid := '5afe0000-0000-4000-8000-000000000004';
  account_too boolean;
begin
  foreach account_too in array array[false, true] loop
    insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (friend, guest, false, 'Gus');
    if account_too then
      insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (friend, account, false, 'Aiko');
    end if;
    perform public.merge_guest_safety(guest, account);
    delete from public.player_blocks where blocker_id = friend and blocked_id = account;
    insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (stranger, guest, true, 'Gus');

    perform public.merge_guest_safety(guest, account);
    assert public.player_safety(array[friend])->friend::text->'blocked' = jsonb_build_array(guest),
      'an unblock holds through the next merge, account blocked too: ' || account_too;
    assert public.player_safety(array[stranger])->stranger::text->'blocked' @> jsonb_build_array(account), 'a new block on the guest is copied';

    perform public.merge_guest_safety(guest, second_account);
    perform public.merge_guest_safety(guest, account);
    assert (select count(*) = 2 and bool_and(blocked_id in (guest, second_account)) from public.player_blocks where blocker_id = friend),
      'the block reaches each account of the guest once';
    delete from public.player_blocks;
  end loop;
end $$;

do $$
declare
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  friend_guest constant uuid := gen_random_uuid();
  blocks_before uuid;
  blocks_after uuid;
begin
  -- Who blocks the guest before and after the first merge: the friend as a guest, as an account, or as both.
  for blocks_before, blocks_after in values (friend_guest, null), (friend_guest, friend), (friend, friend_guest) loop
    insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (blocks_before, guest, blocks_before = friend_guest, 'Gus');
    perform public.merge_guest_safety(guest, account);
    assert (select copied_to = '{}' from public.player_blocks where blocker_id = blocks_before and blocked_id = account), 'a copy starts with an empty list';
    insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name)
      select blocks_after, guest, blocks_after = friend_guest, 'Gus' where blocks_after is not null;
    perform public.merge_guest_safety(friend_guest, friend);
    assert (select copied_to = array[account] from public.player_blocks where blocker_id = friend and blocked_id = guest),
      'a block keeps its list when it is given to the account';

    delete from public.player_blocks where blocker_id = friend and blocked_id = account;
    perform public.merge_guest_safety(guest, account);
    assert public.player_safety(array[friend])->friend::text->'blocked' = jsonb_build_array(guest), 'an unblock holds after the block was given to the account';
    delete from public.player_blocks;
  end loop;
end $$;

do $$
declare
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  second_account constant uuid := '5afe0000-0000-4000-8000-000000000004';
  guest constant uuid := gen_random_uuid();
  stranger constant uuid := gen_random_uuid();
  no_account constant uuid := gen_random_uuid();
begin
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (guest, friend, true, 'Fran');
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[guest])->guest::text->'blocked' = jsonb_build_array(friend), 'a guest who plays on keeps their blocks';
  assert public.player_safety(array[account])->account::text->'blocked' = jsonb_build_array(friend);

  delete from public.player_blocks where blocker_id = account and blocked_id = friend;
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[account])->account::text->'blocked' = '[]', 'an unblock on the account holds through the next merge';

  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (guest, stranger, true, 'New');
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[account])->account::text->'blocked' = jsonb_build_array(stranger), 'only a new block of the guest is added';
  assert (select count(*) = 2 and bool_and(merged and blocker_is_guest) from public.player_blocks where blocker_id = guest);

  perform public.merge_guest_safety(guest, second_account);
  assert public.player_safety(array[second_account])->second_account::text->'blocked' = '[]', 'a block goes to one account';

  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values
    (guest, second_account, true, 'Newer'), (stranger, guest, true, 'Gus');
  insert into public.player_restrictions (player_id, kind, created_by) values (guest, 'voice', friend);
  perform public.merge_guest_safety(guest, no_account);
  assert not exists (select from public.player_blocks where no_account in (blocker_id, blocked_id) or no_account = any(copied_to))
    and not exists (select from public.player_restrictions where player_id = no_account), 'nothing is saved for an account that is gone';
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[account])->account::text->'blocked' @> jsonb_build_array(second_account), 'and the next account still gets it';
  delete from public.player_restrictions;
  delete from public.player_blocks;
end $$;

do $$
declare
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  friend_guest constant uuid := gen_random_uuid();
  blocker_first boolean;
begin
  -- The guest blocked another guest, and both sign in.
  foreach blocker_first in array array[true, false] loop
    insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values (guest, friend_guest, true, 'Fran');
    if blocker_first then perform public.merge_guest_safety(guest, account); end if;
    perform public.merge_guest_safety(friend_guest, friend);
    if not blocker_first then perform public.merge_guest_safety(guest, account); end if;
    assert (select count(*) = 4 and bool_and(blocker_id in (guest, account) and blocked_id in (friend_guest, friend)) from public.player_blocks),
      'guest and account both block guest and account, blocker first: ' || blocker_first;

    delete from public.player_blocks where blocker_id = account and blocked_id = friend;
    perform public.merge_guest_safety(friend_guest, friend);
    perform public.merge_guest_safety(guest, account);
    assert public.player_safety(array[account])->account::text->'blocked' = jsonb_build_array(friend_guest),
      'an unblock on the account holds through both merges, blocker first: ' || blocker_first;
    assert jsonb_array_length(public.player_safety(array[guest])->guest::text->'blocked') = 2, 'the guest still blocks both';
    delete from public.player_blocks;
  end loop;
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  guest constant uuid := gen_random_uuid();
begin
  perform public.apply_moderation(moderator, guest, 'suspend', 'Threats', '{}');
  perform public.merge_guest_safety(guest, account);
  perform public.apply_moderation(moderator, account, 'lift', 'Appeal accepted',
    jsonb_build_object('restrictionId', (select id from public.player_restrictions where player_id = account)));
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[account])->account::text->'restrictions' = '[]', 'a lift on the account holds through the next merge';
  assert (select count(*) = 1 from public.player_restrictions where player_id = account);

  insert into public.player_restrictions (player_id, kind, created_at, created_by) values (guest, 'suspended', now() + interval '1 minute', moderator);
  perform public.merge_guest_safety(guest, account);
  assert jsonb_array_length(public.player_safety(array[account])->account::text->'restrictions') = 1, 'a later restriction on the guest is copied';
  delete from public.player_restrictions;
  delete from public.moderator_log;
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  account constant uuid := '5afe0000-0000-4000-8000-000000000002';
  guest constant uuid := gen_random_uuid();
begin
  insert into public.player_restrictions (player_id, kind, expires_at, created_at, created_by) values
    (account, 'voice', now() + interval '1 day', now() - interval '1 hour', moderator),
    (guest, 'voice', now() + interval '30 days', now(), moderator);
  perform public.merge_guest_safety(guest, account);
  assert public.player_safety(array[account])->account::text->'restrictions'->-1 @> jsonb_build_object('kind', 'voice', 'expiresAt', now() + interval '30 days'),
    'a shorter restriction on the account does not hide the guest''s longer one';
  delete from public.player_restrictions;
end $$;

do $$
declare
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  guest constant uuid := gen_random_uuid();
  room constant uuid := gen_random_uuid();
begin
  perform public.record_room_players(room, 'SAFE01', jsonb_build_array(
    jsonb_build_object('playerId', player, 'isGuest', false, 'displayName', 'Aiko'),
    jsonb_build_object('playerId', player, 'isGuest', false, 'displayName', 'Aiko'),
    jsonb_build_object('playerId', guest, 'isGuest', true, 'displayName', 'Ken'),
    jsonb_build_object('playerId', 'bot_1_7', 'isGuest', false, 'displayName', 'Bot')));
  assert (select jsonb_object_agg(display_name, jsonb_build_array(room_code, player_id, is_guest)) from public.room_players where room_id = room)
    = jsonb_build_object('Aiko', jsonb_build_array('SAFE01', player, false), 'Ken', jsonb_build_array('SAFE01', guest, true)),
    'people are recorded once, bots are not';
  update public.room_players set first_seen_at = now() - interval '1 hour', last_seen_at = now() - interval '1 hour' where room_id = room;
  perform public.record_room_players(room, 'SAFE01', jsonb_build_array(
    jsonb_build_object('playerId', player, 'isGuest', false, 'displayName', 'Aiko 2'),
    jsonb_build_object('playerId', upper(guest::text), 'isGuest', true, 'displayName', 'Ken')));
  assert (select jsonb_object_agg(display_name, jsonb_build_array(first_seen_at, last_seen_at)) from public.room_players where room_id = room)
    = jsonb_build_object('Aiko', jsonb_build_array(now() - interval '1 hour', now() - interval '1 hour'),
        'Aiko 2', jsonb_build_array(now(), now()), 'Ken', jsonb_build_array(now() - interval '1 hour', now())),
    'a rename adds a row and keeps the old name';
  perform public.record_room_players(room, 'SAFE01', '[]');
end $$;

do $$
declare
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  room constant uuid := gen_random_uuid();
  opening constant uuid := gen_random_uuid();
  rematch constant uuid := gen_random_uuid();
  given_line constant uuid := gen_random_uuid();
  denied_line constant uuid := gen_random_uuid();
  later_line constant uuid := gen_random_uuid();
  first_capture jsonb;
  next_capture jsonb;
begin
  first_capture := jsonb_build_array(
    jsonb_build_object('playerId', player, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
      'given', jsonb_build_array(pg_temp.game_line(player, given_line, 'Nice try!', 'avatar-1')),
      'denied', jsonb_build_array(pg_temp.game_line(player, denied_line, 'Not today!', 'avatar-1')))),
    jsonb_build_object('playerId', 'original'),
    jsonb_build_object('playerId', friend, 'avatarId', 'avatar-2'),
    jsonb_build_object('playerId', friend, 'avatarId', 'avatar-2', 'customTaunts', jsonb_build_object('given', 'none',
      'denied', jsonb_build_array('text', '{"text": "No clip", "avatarId": "avatar-2"}'::jsonb,
        '{"text": "No line", "avatarId": "avatar-2", "audioUrl": "https://clips.test/custom-taunts/line.wav"}'::jsonb,
        pg_temp.game_line(friend, gen_random_uuid(), null, 'avatar-2'), pg_temp.game_line(friend, gen_random_uuid(), 'No avatar', null)))),
    jsonb_build_object('playerId', 'bot_1_7', 'customTaunts', jsonb_build_object('given',
      jsonb_build_array(pg_temp.game_line(friend, gen_random_uuid(), 'No player', 'avatar-2')))),
    'seat'::text);
  next_capture := jsonb_build_array(jsonb_build_object('playerId', player, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
    'given', jsonb_build_array(pg_temp.game_line(player, given_line, 'Nice try!', 'avatar-1'), pg_temp.game_line(player, later_line, 'Again!', 'avatar-1')),
    'denied', '[]'::jsonb)));
  insert into public.rooms (id, code, invite_code, player_count, card_removal_variant, status, game_generation)
    values (room, 'SAFE02', left(room::text, 16), 6, 'remove_7s', 'in_progress', opening);

  assert public.capture_game_taunts(room, opening, first_capture) = first_capture;
  assert (select jsonb_object_agg(line_id, jsonb_build_array(generation, player_id, avatar_id, outcome, text, recorded_at))
      from public.room_lines where room_id = room)
    = jsonb_build_object(given_line, jsonb_build_array(opening, player, 'avatar-1', 'given', 'Nice try!', now()),
        denied_line, jsonb_build_array(opening, player, 'avatar-1', 'denied', 'Not today!', now())),
    'a capture records its lines and passes over what is not a line';
  assert public.capture_game_taunts(room, opening, next_capture) = first_capture;
  assert (select count(*) = 2 from public.room_lines where room_id = room), 'a losing capture records nothing';

  update public.rooms set game_generation = rematch where id = room;
  assert public.capture_game_taunts(room, rematch, next_capture) = next_capture;
  assert (select array_agg(line_id order by line_id) = (select array_agg(id order by id) from unnest(array[given_line, denied_line]) as id)
    from public.room_lines where room_id = room and generation = opening), 'a rematch leaves the lines of the first game';
  assert (select array_agg(line_id order by line_id) = (select array_agg(id order by id) from unnest(array[given_line, later_line]) as id)
    from public.room_lines where room_id = room and generation = rematch), 'and records its own';
  assert public.capture_game_taunts(room, opening, first_capture) is null;
  delete from public.rooms where id = room;
  assert (select count(*) = 4 from public.room_lines where room_id = room), 'lines outlive their room';
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  room constant uuid := gen_random_uuid();
  line constant uuid := gen_random_uuid();
  report constant jsonb := jsonb_build_object('reporterId', friend, 'reporterIsGuest', false, 'reportedId', player, 'reportedIsGuest', false,
    'kind', 'line', 'reason', 'hate', 'note', 'Heard twice', 'roomId', room, 'roomCode', 'SAFE03', 'subjectKey', line,
    'evidence', jsonb_build_object('text', 'Rude line'));
  saved public.player_reports;
  broken jsonb;
begin
  assert public.submit_player_report(report) = 'created';
  assert public.submit_player_report(report || '{"reason": "other", "note": null}') = 'duplicate';
  select * into strict saved from public.player_reports where reporter_id = friend;
  assert (saved.reporter_is_guest, saved.reported_id, saved.reported_is_guest, saved.kind, saved.reason, saved.note, saved.room_id, saved.room_code,
      saved.subject_key, saved.evidence, saved.status)
    = (false, player, false, 'line', 'hate', 'Heard twice', room, 'SAFE03', line::text, report->'evidence', 'open')
    and saved.created_at between now() and clock_timestamp() and saved.closed_at is null and saved.closed_by is null, 'a second report of the same thing changes nothing';

  assert public.submit_player_report(report || jsonb_build_object('reporterId', guest, 'reporterIsGuest', true)) = 'created', 'someone else may report it too';
  assert public.submit_player_report(report || jsonb_build_object('subjectKey', gen_random_uuid())) = 'created';
  assert public.submit_player_report(report || '{"kind": "other"}') = 'created', 'two kinds of report can be about the same thing';
  assert public.submit_player_report((report - array['roomId', 'roomCode', 'note', 'evidence']) || '{"kind": "name", "subjectKey": "rude"}') = 'created',
    'a name on a public profile has no room';

  perform public.apply_moderation(moderator, player, 'dismiss', 'Not rude', jsonb_build_object('reportIds', jsonb_build_array(saved.id)));
  assert (select status = 'dismissed' and closed_at = now() and closed_by = moderator from public.player_reports where id = saved.id);
  assert public.submit_player_report(report) = 'created', 'the same thing can be reported again after it was dismissed';
  assert public.submit_player_report(report) = 'duplicate';

  foreach broken in array array[report - 'reporterId', report - 'reportedId', report - 'subjectKey', report || '{"kind": "avatar"}',
    report || '{"reason": "boring"}', report || jsonb_build_object('note', repeat('a', 501)), report || '{"reporterId": "bot_1_7"}'] loop
    assert pg_temp.error_of(format('select public.submit_player_report(%L)', broken || '{"roomCode": "BROKEN"}')) in ('22023', '22P02', '23502', '23514'),
      'refused: ' || broken::text;
  end loop;
  assert public.submit_player_report(report || jsonb_build_object('subjectKey', 'longest note', 'note', repeat('猫', 500))) = 'created';
  delete from public.player_reports;
  delete from public.moderator_log;
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  guest constant uuid := gen_random_uuid();
  report constant jsonb := jsonb_build_object('reporterId', friend, 'reporterIsGuest', false, 'reportedId', player, 'reportedIsGuest', false,
    'kind', 'voice', 'reason', 'threats', 'subjectKey', 'room');
  old_name text;
  open_report uuid;
  second_report uuid;
  friend_report uuid;
  restriction uuid;
  result jsonb;
  attempt text;
begin
  select display_name into old_name from public.user_profiles where id = player;
  perform public.submit_player_report(report);
  select id into strict open_report from public.player_reports;

  foreach attempt in array array['remove_name', 'remove_line', 'voice_off', 'lines_off', 'suspend', 'lift', 'dismiss', 'clear_age'] loop
    assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, %L, ''No'', %L)', friend, player, attempt,
      jsonb_build_object('reportIds', jsonb_build_array(open_report), 'nameKey', 'rude', 'defaultName', 'Player-1', 'lineId', gen_random_uuid(), 'textKey', 'rude')))
      = '42501', 'only a moderator may ' || attempt;
  end loop;
  assert pg_temp.error_of(format('select public.apply_moderation(null, %L, ''voice_off'', ''No'', ''{}'')', player)) = '42501';
  assert not exists (select from public.player_restrictions) and not exists (select from public.removed_lines)
    and not exists (select from public.moderator_log)
    and (select status = 'open' from public.player_reports where id = open_report)
    and (select display_name = old_name and age_group is not null from public.user_profiles where id = player), 'and nothing changed';

  result := public.apply_moderation(moderator, player, 'suspend', 'Threats in voice',
    jsonb_build_object('reportIds', jsonb_build_array(open_report, open_report), 'expiresAt', now() + interval '7 days'));
  select id into strict restriction from public.player_restrictions
    where player_id = player and kind = 'suspended' and expires_at = now() + interval '7 days' and created_by = moderator and lifted_at is null;
  assert (select status = 'actioned' and closed_at = now() and closed_by = moderator from public.player_reports where id = open_report);
  assert result->'audioPath' = 'null' and (select moderator_id = moderator and action = 'suspend' and player_id = player and report_ids = array[open_report]
      and (detail->>'expiresAt')::timestamptz = now() + interval '7 days' and not detail ? 'reportIds' and note = 'Threats in voice' and created_at = now()
    from public.moderator_log where id = (result->>'logId')::uuid), 'the action, the report and the log are saved together';

  perform public.submit_player_report(report);
  perform public.submit_player_report(report || jsonb_build_object('reportedId', friend, 'reporterId', player));
  select id into strict second_report from public.player_reports where status = 'open' and reported_id = player;
  select id into strict friend_report from public.player_reports where status = 'open' and reported_id = friend;
  foreach restriction in array array[open_report, friend_report, gen_random_uuid()] loop
    assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''voice_off'', ''Late'', %L)', moderator, player,
      jsonb_build_object('reportIds', jsonb_build_array(second_report, restriction)))) = 'P0002', 'every named report must be open and about the player';
  end loop;
  assert (select count(*) = 1 from public.player_restrictions) and (select count(*) = 1 from public.moderator_log)
    and (select count(*) = 2 from public.player_reports where status = 'open'), 'a refused action changes nothing';

  perform public.apply_moderation(moderator, player, 'voice_off', 'Until lifted', '{"expiresAt": null}');
  perform public.apply_moderation(moderator, player, 'lines_off', 'No options', null);
  assert (select array_agg(kind order by kind) = array['lines', 'suspended', 'voice'] and count(expires_at) = 1
    from public.player_restrictions where player_id = player), 'a restriction without a date stays until it is lifted';

  select id into strict restriction from public.player_restrictions where kind = 'voice';
  perform public.apply_moderation(moderator, player, 'lift', 'Appeal accepted', jsonb_build_object('restrictionId', restriction));
  assert (select lifted_at = now() and lifted_by = moderator from public.player_restrictions where id = restriction)
    and (select count(*) = 2 from public.player_restrictions where lifted_at is null), 'lift ends one restriction';
  assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''lift'', ''Again'', %L)', moderator, player,
    jsonb_build_object('restrictionId', restriction))) = '22023', 'a restriction is lifted once';
  select id into strict restriction from public.player_restrictions where kind = 'lines';
  assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''lift'', ''Wrong player'', %L)', moderator, friend,
    jsonb_build_object('restrictionId', restriction))) = '22023', 'and only for its own player';

  perform public.apply_moderation(moderator, player, 'remove_name', 'Rude name', '{"nameKey": "rude", "defaultName": "Player-1a2b3c4d"}');
  assert (select display_name = 'Player-1a2b3c4d' and nickname_suggestion = 'Player-1a2b3c4d' from public.user_profiles where id = player),
    'the account has a default name and is asked for a new one';
  assert public.player_safety(array[player])->player::text->'removedNames' = '["rude"]';
  assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''remove_name'', ''No default'', ''{"nameKey": "other"}'')', moderator, player))
    = '23502', 'an account cannot be left without a name';
  perform public.apply_moderation(moderator, guest, 'remove_name', 'Rude guest', '{"nameKey": "rude guest"}');
  assert public.player_safety(array[guest])->guest::text->'removedNames' = '["rude guest"]', 'a guest has no profile to change';

  perform public.apply_moderation(moderator, player, 'clear_age', 'Wrong answer', '{}');
  assert (select age_group is null and rules_version is null and rules_agreed_at is null and age_answered_at is null
    from public.user_profiles where id = player);
  assert public.save_safety_answer(player, 'adult', 1)->>'ageGroup' = 'adult', 'a cleared answer can be given again';

  foreach attempt in array array[
    format('select public.apply_moderation(%L, %L, ''ban'', ''Unknown action'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, null, ''No action'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, ''dismiss'', ''No report'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, ''remove_name'', ''No name'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, ''remove_line'', ''No line'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, ''remove_line'', ''No text'', ''{"lineId": "%s"}'')', moderator, player, gen_random_uuid()),
    format('select public.apply_moderation(%L, %L, ''remove_line'', ''No account'', ''{"lineId": "%s", "textKey": "rude"}'')', moderator, guest, gen_random_uuid()),
    format('select public.apply_moderation(%L, %L, ''lift'', ''No restriction'', ''{}'')', moderator, player),
    format('select public.apply_moderation(%L, %L, ''clear_age'', ''No account'', ''{}'')', moderator, guest),
    format('select public.apply_moderation(%L, %L, ''suspend'', ''Already over'', ''{"expiresAt": "2020-01-01T00:00:00Z"}'')', moderator, player)] loop
    assert pg_temp.error_of(attempt) = '22023', 'refused: ' || attempt;
  end loop;
  foreach attempt in array array[null, '', '  ', repeat('a', 501)] loop
    assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''voice_off'', %L, ''{}'')', moderator, player, attempt)) in ('23502', '23514'),
      'every action needs a short note';
  end loop;
  assert (select array_agg(action order by action) = array['clear_age', 'lift', 'lines_off', 'remove_name', 'remove_name', 'suspend', 'voice_off']
    from public.moderator_log), 'the log has one row per action and none for a refused one';
  delete from public.player_reports;
  delete from public.player_restrictions;
  delete from public.moderator_log;
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  first_line constant uuid := pg_temp.save_line(player, 'avatar-1', 'First');
  other_avatar_line constant uuid := pg_temp.save_line(player, 'avatar-2', 'Other avatar');
  newer_line constant uuid := pg_temp.save_line(player, 'avatar-1', 'Newer');
  friend_line constant uuid := pg_temp.save_line(friend, 'avatar-1', 'Friendly');
  rooms constant uuid[] := array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  before jsonb[];
  removals constant uuid[] := array[first_line, other_avatar_line, newer_line];
  usage constant jsonb := (select jsonb_agg(to_jsonb(used) order by user_id) from public.user_taunt_monthly_usage as used);
  slots constant jsonb := (select jsonb_agg(jsonb_build_array(user_id, slot, generation_month, generation_count) order by user_id) from public.user_taunts);
  removed uuid;
  removed_before jsonb;
  result jsonb;
begin
  assert (select generation_count = 3 from public.user_taunt_monthly_usage where user_id = player);
  assert exists (select from public.retired_taunt_audio where audio_path = player || '/' || first_line || '.wav');
  before := array[
    jsonb_build_array(
      jsonb_build_object('playerId', friend, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
        'given', jsonb_build_array(pg_temp.game_line(friend, friend_line, 'Friendly', 'avatar-1')), 'denied', '[]'::jsonb)),
      jsonb_build_object('playerId', player, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
        'given', jsonb_build_array(pg_temp.game_line(player, first_line, 'First', 'avatar-1')), 'denied', '[]'::jsonb)),
      jsonb_build_object('playerId', 'original')),
    jsonb_build_array(
      jsonb_build_object('playerId', player, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
        'given', '[]'::jsonb, 'denied', jsonb_build_array(pg_temp.game_line(player, newer_line, 'Newer', 'avatar-1'),
          pg_temp.game_line(player, first_line, 'First', 'avatar-1'), pg_temp.game_line(player, other_avatar_line, 'Other avatar', 'avatar-2'))))),
    jsonb_build_array(
      jsonb_build_object('playerId', friend, 'avatarId', 'avatar-1', 'customTaunts', jsonb_build_object(
        'given', jsonb_build_array(pg_temp.game_line(friend, friend_line, 'Friendly', 'avatar-1')), 'denied', '[]'::jsonb)))];
  insert into public.game_taunt_snapshots (room_id, generation, recordings)
    select rooms[n], gen_random_uuid(), before[n] from generate_series(1, 3) as n;

  result := public.apply_moderation(moderator, player, 'remove_line', 'Rude line', jsonb_build_object('lineId', first_line, 'textKey', 'first'));
  assert result->>'audioPath' = player || '/' || first_line || '.wav';
  assert (select action = 'remove_line' and detail = jsonb_build_object('lineId', first_line, 'textKey', 'first', 'audioPath', result->'audioPath')
    from public.moderator_log where id = (result->>'logId')::uuid), 'the log names the clip, so its removal can be tried again';
  assert (select user_id = player and text_key = 'first' and audio_path = result->>'audioPath' and removed_at = now() and removed_by = moderator
    from public.removed_lines where line_id = first_line);
  assert (select num_nulls(avatar_id, outcome, slot) = 3 from public.removed_lines where line_id = first_line), 'a replaced line has no place';
  assert not exists (select from public.retired_taunt_audio where audio_path = result->>'audioPath');
  assert (select array_agg(audio_path order by avatar_id) from public.user_avatar_taunts where user_id = player)
    = array[player || '/' || newer_line || '.wav', player || '/' || other_avatar_line || '.wav'], 'newer lines and other avatars stay';
  assert (select text = 'Newer' and audio_path = player || '/' || newer_line || '.wav' from public.user_taunts where user_id = player);
  assert (select snapshot.recordings = jsonb_set(before[1], '{1,customTaunts,given}', '[]') from public.game_taunt_snapshots as snapshot where room_id = rooms[1]),
    'the game loses this line and nothing else';
  assert (select snapshot.recordings = before[2] #- '{0,customTaunts,denied,1}' from public.game_taunt_snapshots as snapshot where room_id = rooms[2]),
    'the lines around it keep their order';
  assert (select snapshot.recordings = before[3] from public.game_taunt_snapshots as snapshot where room_id = rooms[3]);

  foreach removed in array removals loop
    assert public.apply_moderation(moderator, player, 'remove_line', 'Rude lines', jsonb_build_object('lineId', removed, 'textKey', 'first'))->>'audioPath'
      = player || '/' || removed || '.wav', 'a line can be removed again';
  end loop;
  assert pg_temp.error_of(format('select public.apply_moderation(%L, %L, ''remove_line'', ''Mixed up'', %L)', moderator, friend,
    jsonb_build_object('lineId', first_line, 'textKey', 'first'))) = '22023', 'a removed line belongs to one player';
  assert (select jsonb_object_agg(line_id, jsonb_build_array(avatar_id, outcome, slot)) from public.removed_lines where user_id = player)
    = jsonb_build_object(first_line, '[null, null, null]'::jsonb, newer_line, '["avatar-1", "given", 0]'::jsonb,
        other_avatar_line, '["avatar-2", "given", 0]'::jsonb), 'only a line that was still saved has a place';
  assert not exists (select from public.moderator_log where detail ?| array['avatarId', 'outcome', 'slot', 'text']);

  -- The player has seen the notice for one of them.
  update public.removed_lines set avatar_id = null, outcome = null, slot = null where line_id = newer_line;
  removed_before := (select jsonb_agg(to_jsonb(line) order by line_id) from public.removed_lines as line);
  foreach removed in array removals loop
    perform public.apply_moderation(moderator, player, 'remove_line', 'Again', jsonb_build_object('lineId', removed, 'textKey', 'first'));
  end loop;
  assert removed_before = (select jsonb_agg(to_jsonb(line) order by line_id) from public.removed_lines as line), 'a second removal changes nothing';
  assert not exists (select from public.user_avatar_taunts where user_id = player);
  assert (select text = '' and avatar_id is null and audio_path is null from public.user_taunts where user_id = player);
  assert (select snapshot.recordings = jsonb_set(before[2], '{0,customTaunts,denied}', '[]') from public.game_taunt_snapshots as snapshot where room_id = rooms[2]);
  assert (select snapshot.recordings = before[3] from public.game_taunt_snapshots as snapshot where room_id = rooms[3])
    and (select count(*) = 1 from public.user_avatar_taunts where user_id = friend), 'another player keeps their line';
  assert usage = (select jsonb_agg(to_jsonb(used) order by user_id) from public.user_taunt_monthly_usage as used)
    and slots = (select jsonb_agg(jsonb_build_array(user_id, slot, generation_month, generation_count) order by user_id) from public.user_taunts),
    'a removed line still counts for the month';
  delete from public.moderator_log;
end $$;

do $$
declare
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  report constant jsonb := jsonb_build_object('reporterId', friend, 'reporterIsGuest', false, 'reportedId', player, 'reportedIsGuest', false,
    'kind', 'other', 'reason', 'other', 'subjectKey', 'room 1');
begin
  delete from public.player_reports;
  assert (select count(*) = 1 from public.report_alerts);
  assert pg_temp.error_of('insert into public.report_alerts default values') = '23505', 'there is one alert row';
  assert public.claim_report_alert() = 0, 'nothing to say without a report';
  perform public.submit_player_report(report);
  assert public.claim_report_alert() = 1;
  assert public.claim_report_alert() = 0, 'only one caller sends it';
  perform public.finish_report_alert(null);
  assert (select last_sent_at = now() and last_error is null from public.report_alerts);

  update public.report_alerts set last_attempt_at = now() - interval '16 minutes', last_sent_at = now() - interval '16 minutes';
  update public.player_reports set created_at = now() - interval '17 minutes';
  assert public.claim_report_alert() = 0, 'a report is announced once';
  assert (select last_attempt_at = now() - interval '16 minutes' from public.report_alerts), 'and the next one need not wait';
  perform public.submit_player_report(report || '{"subjectKey": "room 2"}');
  update public.report_alerts set last_attempt_at = now() - interval '14 minutes';
  assert public.claim_report_alert() = 0, 'at most one attempt in 15 minutes';
  update public.report_alerts set last_attempt_at = now() - interval '15 minutes';
  assert public.claim_report_alert() = 2, 'the next one counts every open report';

  perform public.finish_report_alert('Mail server unavailable');
  assert (select last_error = 'Mail server unavailable' and last_sent_at = now() - interval '16 minutes' from public.report_alerts);
  assert public.claim_report_alert() = 0;
  update public.report_alerts set last_attempt_at = now() - interval '15 minutes';
  assert public.claim_report_alert() = 2, 'a failed alert is tried again';
  update public.report_alerts set last_attempt_at = now() - interval '2 seconds';
  perform public.finish_report_alert(null);
  assert (select last_error is null and last_sent_at = now() - interval '2 seconds' from public.report_alerts), 'a report that came in while sending is still new';

  update public.report_alerts set last_attempt_at = null, last_sent_at = null;
  update public.player_reports set status = 'dismissed', closed_at = now();
  assert public.claim_report_alert() = 0, 'closed reports need no email';
  assert (select last_attempt_at is null from public.report_alerts);
  delete from public.player_reports;
end $$;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  room constant uuid := gen_random_uuid();
  line constant uuid := gen_random_uuid();
begin
  delete from public.room_players;
  delete from public.room_lines;
  delete from public.removed_lines;
  insert into public.room_players (room_id, room_code, player_id, is_guest, display_name, first_seen_at, last_seen_at) values
    (room, 'SAFE04', player, false, 'past', now() - interval '60 days', now() - interval '31 days'),
    (room, 'SAFE04', player, false, 'kept', now() - interval '60 days', now() - interval '29 days');
  insert into public.room_voice_sessions (session_id, room_id, player_id, joined_at, left_at) values
    (gen_random_uuid(), room, player, now() - interval '32 days', now() - interval '31 days'),
    (gen_random_uuid(), room, player, now() - interval '31 days', null),
    (gen_random_uuid(), room, friend, now() - interval '31 days', now() - interval '29 days'),
    (gen_random_uuid(), room, friend, now() - interval '29 days', null);
  insert into public.room_lines (room_id, generation, player_id, line_id, avatar_id, outcome, text, recorded_at) values
    (room, gen_random_uuid(), player, gen_random_uuid(), 'avatar-1', 'given', 'past', now() - interval '31 days'),
    (room, gen_random_uuid(), player, gen_random_uuid(), 'avatar-1', 'given', 'kept', now() - interval '29 days');
  insert into public.player_reports (reporter_id, reporter_is_guest, reported_id, reported_is_guest, kind, reason, subject_key, status, created_at, closed_at, closed_by) values
    (friend, false, player, false, 'other', 'other', 'past', 'actioned', now() - interval '100 days', now() - interval '91 days', moderator),
    (friend, false, player, false, 'other', 'other', 'past', 'dismissed', now() - interval '100 days', now() - interval '91 days', moderator),
    (friend, false, player, false, 'other', 'other', 'kept', 'actioned', now() - interval '100 days', now() - interval '89 days', moderator),
    (friend, false, player, false, 'other', 'other', 'open', 'open', now() - interval '200 days', null, null);
  insert into public.player_restrictions (player_id, kind, name_key, expires_at, created_at, lifted_at, created_by) values
    (player, 'name', 'past, lifted', null, now() - interval '3 years', now() - interval '1 year 1 day', moderator),
    (player, 'name', 'past, expired', now() - interval '1 year 1 day', now() - interval '3 years', null, moderator),
    (player, 'name', 'past, lifted early', now() - interval '300 days', now() - interval '3 years', now() - interval '1 year 1 day', moderator),
    (player, 'name', 'kept, lifted', null, now() - interval '3 years', now() - interval '1 year' + interval '1 day', moderator),
    (player, 'name', 'kept, expired', now() - interval '1 year' + interval '1 day', now() - interval '3 years', null, moderator),
    (player, 'name', 'kept, active', null, now() - interval '3 years', null, moderator);
  insert into public.moderator_log (moderator_id, action, player_id, note, created_at) values
    (moderator, 'voice_off', player, 'past', now() - interval '1 year 1 day'),
    (moderator, 'voice_off', player, 'kept', now() - interval '1 year' + interval '1 day');
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name, created_at) values
    (gen_random_uuid(), player, true, 'past', now() - interval '181 days'),
    (gen_random_uuid(), player, true, 'kept', now() - interval '179 days'),
    (friend, player, false, 'kept, account', now() - interval '3 years');
  insert into public.removed_lines (line_id, user_id, text_key, audio_path, removed_at, removed_by)
    values (line, player, 'rude', player || '/' || line || '.wav', now() - interval '3 years', moderator);

  perform public.purge_player_safety();
  assert (select array_agg(display_name) = array['kept'] from public.room_players), 'names stay 30 days';
  assert (select count(*) = 2 and bool_and(player_id = friend) from public.room_voice_sessions), 'voice times stay 30 days, also without an end';
  assert (select array_agg(text) = array['kept'] from public.room_lines), 'lines stay 30 days';
  assert (select array_agg(subject_key order by subject_key) = array['kept', 'open'] from public.player_reports), 'closed reports stay 90 days, open ones until closed';
  assert (select array_agg(name_key order by name_key) = array['kept, active', 'kept, expired', 'kept, lifted'] from public.player_restrictions),
    'restrictions stay a year after they end';
  assert (select array_agg(note) = array['kept'] from public.moderator_log), 'the log stays a year';
  assert (select array_agg(known_name order by known_name) = array['kept', 'kept, account'] from public.player_blocks), 'blocks made by guests stay 180 days';
  assert (select count(*) = 1 from public.removed_lines), 'removed lines stay with the account';
  assert (select count(*) = 1 from public.moderators) and (select count(*) = 1 from public.report_alerts);
end $$;

reset role;
do $$
declare
  dealt constant jsonb := '{"status": "active", "scores": {"1": 2}, "players": [
    {"playerId": "grown", "displayName": "Alice", "isBot": false, "agreed": true, "adult": true},
    {"playerId": "teen", "displayName": "Brave Otter", "isBot": false, "agreed": true, "adult": false},
    {"playerId": "bot", "displayName": "Ziggy", "isBot": true}]}';
  state jsonb;
begin
  -- An update would set updated_at to now(), so the ages go in with the rows.
  insert into public.rooms (code, invite_code, spectator_token, player_count, card_removal_variant, status, game_state, updated_at)
  select code, 'ended-' || code, 'spectate-' || code, 6, 'remove_7s', status::public.room_status, game_state, now() - age::interval
    from (values
      ('OLD001', 'in_progress', '3 hours', dealt), ('NEW001', 'in_progress', '1 hour', dealt),
      ('LOBBY1', 'waiting', '25 hours', null), ('ODD001', 'starting', '3 hours', null),
      ('ODD002', 'in_progress', '3 hours', '"text"'), ('ODD003', 'in_progress', '3 hours', '{"players": {"adult": true}}'),
      ('ODD004', 'in_progress', '3 hours', '{"players": []}'), ('ODD005', 'in_progress', '3 hours', '{"status": "active"}'),
      ('ODD006', 'in_progress', '3 hours', '{"players": [null, 1, "adult", ["adult"], {"adult": "yes", "agreed": true}]}')
    ) room(code, status, age, game_state);
  insert into public.game_updates (room_id, sequence, event)
    select id, 1, '{"changes": [[["scores", "1"], 3]]}' from public.rooms where code in ('OLD001', 'NEW001');

  assert public.mark_stale_games_abandoned() = 8;

  select game_state into state from public.rooms where code = 'OLD001' and status = 'abandoned';
  assert state = jsonb_set(dealt, '{players}', '[
    {"playerId": "grown", "displayName": "Alice", "isBot": false, "agreed": true},
    {"playerId": "teen", "displayName": "Brave Otter", "isBot": false},
    {"playerId": "bot", "displayName": "Ziggy", "isBot": true}]'), 'only the flags go from a game that ends: ' || coalesce(state::text, 'null');
  assert (select game_state = dealt and status = 'in_progress' from public.rooms where code = 'NEW001'), 'a running game stays as it is';
  assert (select count(*) from public.game_updates join public.rooms on id = room_id where code in ('OLD001', 'NEW001')) = 2;
  assert (select game_state is null and status = 'cancelled' from public.rooms where code = 'LOBBY1');
  assert (select jsonb_object_agg(code, game_state) from public.rooms where code like 'ODD%' and status = 'abandoned') = '{
    "ODD001": null, "ODD002": "text", "ODD003": {"players": {"adult": true}}, "ODD004": {"players": []},
    "ODD005": {"status": "active"}, "ODD006": {"players": [null, 1, "adult", ["adult"], {}]}}', 'an odd state must not stop the clean-up';
end $$;

-- Supabase Auth deletes a user with its own role, which has no rights on these tables.
grant usage on schema auth to supabase_auth_admin;
grant select, delete on auth.users to supabase_auth_admin;

do $$
declare
  moderator constant uuid := '5afe0000-0000-4000-8000-000000000001';
  player constant uuid := '5afe0000-0000-4000-8000-000000000002';
  friend constant uuid := '5afe0000-0000-4000-8000-000000000003';
  leaver constant uuid := '5afe0000-0000-4000-8000-000000000005';
  room constant uuid := gen_random_uuid();
  line constant uuid := gen_random_uuid();
  report constant jsonb := jsonb_build_object('reporterId', leaver, 'reporterIsGuest', false, 'reportedId', player, 'reportedIsGuest', false,
    'kind', 'other', 'reason', 'other', 'subjectKey', 'filed 1');
begin
  delete from public.player_blocks;
  delete from public.player_restrictions;
  delete from public.player_reports;
  delete from public.room_players;
  delete from public.room_voice_sessions;
  delete from public.room_lines;
  delete from public.removed_lines;
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name, copied_to) values
    (leaver, friend, false, 'made', '{}'), (friend, leaver, false, 'received', '{}'), (friend, player, false, 'kept', array[leaver, moderator]);
  insert into public.player_restrictions (player_id, kind, name_key, created_by) values
    (leaver, 'name', 'gone', moderator), (leaver, 'suspended', null, moderator), (player, 'name', 'kept', moderator);
  insert into public.room_players (room_id, room_code, player_id, is_guest, display_name)
    values (room, 'SAFE05', leaver, false, 'Leaver'), (room, 'SAFE05', player, false, 'Aiko');
  insert into public.room_voice_sessions (session_id, room_id, player_id, joined_at)
    values (gen_random_uuid(), room, leaver, now()), (gen_random_uuid(), room, player, now());
  insert into public.room_lines (room_id, generation, player_id, line_id, avatar_id, outcome, text)
    values (room, room, leaver, line, 'avatar-1', 'given', 'Gone'), (room, room, player, gen_random_uuid(), 'avatar-1', 'given', 'Here');
  insert into public.removed_lines (line_id, user_id, text_key, audio_path, removed_by, avatar_id, outcome, slot)
    values (line, leaver, 'gone', leaver || '/' || line || '.wav', moderator, 'avatar-1', 'given', 0);
  insert into public.moderators (user_id) values (leaver);
  perform public.submit_player_report(report);
  perform public.submit_player_report(report || '{"subjectKey": "filed 2"}');
  perform public.submit_player_report(report || jsonb_build_object('reporterId', friend, 'reportedId', leaver, 'subjectKey', 'about'));

  set local role supabase_auth_admin;
  delete from auth.users where id = leaver;
  assert found, 'the account must be deleted';
  reset role;

  assert (select array_agg(known_name) = array['kept'] from public.player_blocks), 'blocks go in both directions';
  assert (select copied_to = array[moderator] from public.player_blocks), 'no other block still names the account';
  assert (select jsonb_agg(jsonb_build_array(player_id, kind) order by kind) from public.player_restrictions)
    = jsonb_build_array(jsonb_build_array(player, 'name'), jsonb_build_array(leaver, 'suspended')), 'a removed name goes with its account, a suspension stays';
  assert (select array_agg(player_id) = array[player] from public.room_players)
    and (select array_agg(player_id) = array[player] from public.room_voice_sessions)
    and (select array_agg(player_id) = array[player] from public.room_lines), 'room records of that account go, others stay';
  assert not exists (select from public.removed_lines) and (select array_agg(user_id) = array[moderator] from public.moderators);
  assert (select jsonb_object_agg(subject_key, jsonb_build_array(reporter_id, reported_id, status)) from public.player_reports)
    = jsonb_build_object('filed 1', jsonb_build_array(null, player, 'open'), 'filed 2', jsonb_build_array(null, player, 'open'),
        'about', jsonb_build_array(friend, leaver, 'open')), 'reports stay, without the account that filed them';
end $$;

rollback;

\set ON_ERROR_STOP on
begin;

-- A grant stops at the end of the UTC month, so one made in the last three hours is shorter.
create function pg_temp.month_capped(seconds bigint, granted_at bigint) returns bigint language sql as $$
  select least(seconds, extract(epoch from
    date_trunc('month', to_timestamp(granted_at) at time zone 'UTC') + interval '1 month')::bigint - granted_at);
$$;

do $$
declare
  player uuid := gen_random_uuid();
  roster_a text := 'ABC123-' || repeat('a', 32);
  roster_b text := 'ABC123-' || repeat('b', 32);
  reservation jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  delete from public.voice_windows;
  begin
    perform public.reserve_metered_voice_window(player, 'ABC123-bad-suffix');
    raise exception 'malformed voice room key was accepted';
  exception when check_violation then
    null;
  end;
  reservation := public.reserve_metered_voice_window(player, roster_a);
  assert public.finish_voice_window((reservation->>'claim_id')::uuid, true);
  assert public.reserve_metered_voice_window(player, roster_a) = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
  -- Only a shortened grant leaves a balance for another room.
  assert (public.reserve_metered_voice_window(player, roster_b) is null)
    = (pg_temp.month_capped(10800, (reservation->>'expires_at')::bigint - 20) = 10800);
end;
$$;

do $$
declare
  player uuid := gen_random_uuid();
  rival uuid := gen_random_uuid();
  filler uuid := gen_random_uuid();
  current_month date := date_trunc('month', clock_timestamp() at time zone 'UTC')::date;
  next_month_epoch bigint := extract(epoch from current_month + interval '1 month');
  reservation jsonb;
  abandoned_claim uuid := gen_random_uuid();
  failed_claim uuid;
  retry_claim uuid;
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  delete from public.voice_windows;

  assert not has_function_privilege('anon', 'public.reserve_metered_voice_window(uuid,text,boolean)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.reserve_metered_voice_window(uuid,text,boolean)', 'EXECUTE');
  assert not has_function_privilege('anon', 'public.finish_voice_window(uuid,boolean)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.finish_voice_window(uuid,boolean)', 'EXECUTE');
  assert not has_table_privilege('authenticated', 'public.voice_windows', 'SELECT');

  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds, claim_id, claim_until) values
    ((current_month - interval '1 month')::date, player, 'ABC123', 1, 1800, null, null),
    (current_month, player, 'ABC123', 1, 9000, null, null),
    (current_month, player, 'ABC123', 2, 1740, null, null),
    (current_month, player, 'ABC123', next_month_epoch, 1800, abandoned_claim, 1);

  set local role service_role;
  reservation := public.reserve_metered_voice_window(player, 'ABC123');
  failed_claim := (reservation->>'claim_id')::uuid;
  assert failed_claim is not null and (reservation->>'expires_at')::bigint <= next_month_epoch;
  assert public.reserve_metered_voice_window(player, 'ABC123') = '{"retry":true}'::jsonb;
  assert not public.finish_voice_window(abandoned_claim, true);
  assert public.finish_voice_window(failed_claim, false);
  assert (select sum(reserved_seconds) from public.voice_windows where account_id = player) = 10740;

  reservation := public.reserve_metered_voice_window(player, 'ABC123');
  retry_claim := (reservation->>'claim_id')::uuid;
  assert retry_claim is not null and retry_claim <> failed_claim;
  assert not public.finish_voice_window(failed_claim, false);
  assert public.finish_voice_window(retry_claim, true);
  assert not public.finish_voice_window(retry_claim, false);
  assert public.reserve_metered_voice_window(player, 'ABC123') = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
  assert (select sum(reserved_seconds) from public.voice_windows where account_id = player) = 10800;
  assert public.reserve_metered_voice_window(player, 'ABC124') is null;

  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
    select current_month, gen_random_uuid(), 'ABC125', 1, 1800
    from generate_series(1, 293);
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
    values (current_month, filler, 'ABC125', 1, 1800);
  assert public.reserve_metered_voice_window(rival, 'ABC123') is null;
  update public.voice_windows set reserved_seconds = 1740 where account_id = filler;

  assert public.reserve_metered_voice_window(rival, 'ABC123') is not null;
  assert (select reserved_seconds from public.voice_windows where account_id = rival) = 60;
  assert (select sum(reserved_seconds) from public.voice_windows) = 540000;
  assert public.reserve_metered_voice_window(rival, 'ABC124') is null;
  assert public.reserve_metered_voice_window(player, 'ABC123') = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
end;
$$;


do $$
declare
  player uuid := gen_random_uuid();
  other_player uuid := gen_random_uuid();
  room text;
  grant_data jsonb;
  connected_at bigint;
  duration_seconds integer;
  full_seconds integer;
  granted_seconds integer;
  visit uuid;
  report jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  delete from public.voice_windows;
  assert not has_function_privilege('authenticated', 'public.voice_balance(uuid)', 'EXECUTE');
  assert not has_table_privilege('anon', 'public.voice_call_sessions', 'SELECT');
  assert not has_function_privilege('authenticated',
    'public.record_voice_participation(uuid,text,uuid,numeric,numeric,numeric)', 'EXECUTE');
  assert public.voice_balance(player)->>'remainingSeconds' = '10800';

  foreach room in array array['ROOM01','ROOM02'] loop
    duration_seconds := case when room = 'ROOM01' then 3600 else 900 end;
    full_seconds := case when room = 'ROOM01' then 10800 else 7200 end;
    grant_data := public.reserve_metered_voice_window(player, room);
    assert public.finish_voice_window((grant_data->>'claim_id')::uuid, true);
    granted_seconds := pg_temp.month_capped(full_seconds, (grant_data->>'expires_at')::bigint - 20);
    assert (grant_data->>'call_seconds')::integer = granted_seconds - 20;
    if granted_seconds < full_seconds then
      -- The accounting below needs the full grant.
      update public.voice_windows set expires_at = expires_at - reserved_seconds + full_seconds,
        reserved_seconds = full_seconds where grant_id = (grant_data->>'claim_id')::uuid;
    end if;
    update public.voice_windows set expires_at = expires_at - duration_seconds - 5,
      admit_until = admit_until - duration_seconds - 5
      where grant_id = (grant_data->>'claim_id')::uuid
      returning expires_at - reserved_seconds + 1 into connected_at;
    visit := gen_random_uuid();
    report := jsonb_build_array(jsonb_build_object('session_id', visit, 'joined_at', connected_at, 'duration', 120));
    perform public.reconcile_voice_history((grant_data->>'claim_id')::uuid, report);
    perform public.record_voice_participation(player, room, visit, connected_at, null);
    assert (select reported_duration from public.voice_call_sessions where session_id = visit) = 120;
    perform public.record_voice_participation(player, room, visit, connected_at, null, duration_seconds);
    assert public.reserve_metered_voice_window(player, 'RIVAL1') is null;
    assert (select sum(app_committed) from public.voice_window_usage(date_trunc('month', now() at time zone 'UTC')::date,
      extract(epoch from now()), player)) = 10800;
    perform public.record_voice_participation(player, room, visit, connected_at, duration_seconds);
    perform public.record_voice_participation(player, room, visit, connected_at, null);
    perform public.record_voice_participation(player, room, visit, connected_at, duration_seconds);
    if room = 'ROOM01' then
      assert public.voice_balance(player)->>'remainingSeconds' = '7200';
    end if;
  end loop;

  assert public.voice_balance(player) = '{"remainingSeconds":6300,"totalSeconds":10800,"poolStatus":"available"}'::jsonb;
  assert public.voice_balance(other_player)->>'remainingSeconds' = '10800';
  assert public.reserve_metered_voice_window(player, 'ROOM03')->>'claim_id' is not null;
  assert public.voice_balance(player)->>'remainingSeconds' = '6300';

  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds)
    values (date_trunc('month', now() at time zone 'UTC')::date, other_player, 'LEGACY',
      floor(extract(epoch from now())) - 300, 1800) returning grant_id,
        expires_at - reserved_seconds + 2 into visit, connected_at;
  assert exists (select from public.unsettled_voice_windows(other_player, false) where grant_id = visit);
  report := jsonb_build_array(jsonb_build_object('session_id', gen_random_uuid(),
     'joined_at', connected_at, 'duration', 30));
  perform public.reconcile_voice_history(visit, report);
  perform public.reconcile_voice_history(visit, report);
  assert public.voice_balance(other_player)->>'remainingSeconds' = '10770';
end;
$$;

do $$
declare
  player uuid := gen_random_uuid();
  visit uuid := gen_random_uuid();
  grant_key uuid := gen_random_uuid();
  today date := date_trunc('month', now() at time zone 'UTC')::date;
  started bigint := floor(extract(epoch from now())) - 2400;
  totals record;
begin
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, grant_id, admit_until)
    values (today, player, 'MISSED', started + 1220, 1220, grant_key, started + 20);
  perform public.record_voice_participation(player, 'MISSED', visit, started + 1, null);
  perform public.reconcile_voice_history(grant_key, '[]');
  assert public.voice_balance(player)->>'remainingSeconds' = '10800';
  perform public.record_voice_participation(player, 'MISSED', visit, started + 1, null, 90);
  perform public.reconcile_voice_history(grant_key, '[]');
  select * into totals from public.voice_window_usage(today, extract(epoch from now()), player);
  assert totals.used = 90 and totals.committed = 90 and totals.app_committed = 1220;
  assert not exists (select from public.unsettled_voice_windows(player, false) where grant_id = grant_key);
  perform public.record_voice_participation(player, 'MISSED', visit, started + 1, 120);
  select * into totals from public.voice_window_usage(today, extract(epoch from now()), player);
  assert totals.used = 120 and totals.committed = 120 and totals.app_committed = 120;
end;
$$;

do $$
declare
  player uuid := gen_random_uuid();
  legacy jsonb;
  metered jsonb;
  started bigint;
  earliest bigint;
  latest bigint;
begin
  delete from public.voice_windows;
  started := floor(extract(epoch from clock_timestamp()));
  earliest := started + pg_temp.month_capped(10800, started);
  latest := started + 1 + pg_temp.month_capped(10800, started + 1);
  legacy := public.reserve_voice_window(player, 'OLDNEW');
  assert (legacy->>'expires_at')::bigint between earliest and latest and not (legacy ? 'call_seconds');
  assert public.finish_voice_window((legacy->>'claim_id')::uuid, true);
  metered := public.reserve_metered_voice_window(player, 'OLDNEW');
  assert metered = jsonb_set(legacy, '{claim_id}', 'null'::jsonb);

  player := gen_random_uuid();
  metered := public.reserve_metered_voice_window(player, 'NEWOLD');
  assert (metered->>'call_seconds')::bigint = pg_temp.month_capped(10800, (metered->>'expires_at')::bigint - 20) - 20
    and (metered->>'expires_at')::bigint <= started + 21;
  assert public.reserve_voice_window(player, 'NEWOLD') = '{"retry":true}'::jsonb;
  assert public.finish_voice_window((metered->>'claim_id')::uuid, true);
  legacy := public.reserve_voice_window(player, 'NEWOLD');
  assert not (legacy ? 'call_seconds') and (legacy->>'expires_at')::bigint between earliest and latest;
  metered := public.reserve_metered_voice_window(player, 'NEWOLD');
  assert not (metered ? 'call_seconds') and (metered->>'expires_at')::bigint between earliest and latest;
  assert (select count(*) from public.voice_windows where account_id = player) = 1;
  assert not has_function_privilege('anon', 'public.reserve_voice_window(uuid,text)', 'EXECUTE');
end;
$$;

do $$
declare
  player uuid := gen_random_uuid();
  today date := date_trunc('month', now() at time zone 'UTC')::date;
  balance integer;
  grant_data jsonb;
  funded integer;
begin
  foreach balance in array array[1, 20, 21, 59, 60, 61, 79, 80, 81] loop
    delete from public.voice_windows;
    insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds)
      values (today, player, 'SPENT1', 1, 9000), (today, player, 'SPENT2', 1, 1800 - balance);
    grant_data := public.reserve_metered_voice_window(player, 'FINAL1');
    select reserved_seconds into strict funded from public.voice_windows
      where grant_id = (grant_data->>'claim_id')::uuid;
    if balance < 80 then
      assert not (grant_data ? 'call_seconds') and funded = balance;
      assert (grant_data->>'expires_at')::bigint =
        (select expires_at from public.voice_windows where grant_id = (grant_data->>'claim_id')::uuid);
    else
      assert (grant_data->>'call_seconds')::integer = balance - 20 and funded = balance;
    end if;
    assert (public.voice_balance(player)->>'remainingSeconds')::integer = balance;
  end loop;
end;
$$;

do $$
declare
  player uuid := gen_random_uuid();
  older uuid := gen_random_uuid();
  newer uuid := gen_random_uuid();
  visit uuid := gen_random_uuid();
  today date := date_trunc('month', now() at time zone 'UTC')::date;
  started bigint := floor(extract(epoch from now())) - 180;
begin
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, grant_id, admit_until)
    values (today, player, 'REJOIN', started + 1220, 1220, older, started + 20),
           (today, player, 'REJOIN', started + 1280, 1220, newer, started + 80);
  assert public.record_voice_participation(player, 'REJOIN', visit, started + 65, null, 110) = newer;
  perform public.reconcile_voice_history(older, '[]');
  assert (select sum(committed) from public.voice_window_usage(today, extract(epoch from now()), player)) = 1220;
  assert public.record_voice_participation(player, 'REJOIN', visit, started + 65, 115) = newer;
  assert public.voice_balance(player)->>'remainingSeconds' = '10685';
end;
$$;

do $$
declare
  today date := date_trunc('month', now() at time zone 'UTC')::date;
  player uuid := gen_random_uuid();
  visit uuid;
begin
  delete from public.voice_windows;
  assert not has_function_privilege('authenticated', 'public.voice_pool_status()', 'execute');
  assert public.voice_pool_status() = 'available';
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
    select today, gen_random_uuid(), 'POOL01', 1800, 1800 from generate_series(1, 300);
  assert public.voice_balance(player)->>'poolStatus' = 'reserved';
  insert into public.voice_call_sessions (session_id, grant_id, joined_at, duration)
    select gen_random_uuid(), grant_id, 0, 1800 from public.voice_windows;
  assert public.voice_balance(player)->>'poolStatus' = 'exhausted';
  select session_id into visit from public.voice_call_sessions limit 1;
  update public.voice_call_sessions set duration = 1799.5 where session_id = visit;
  assert public.voice_pool_status() = 'reserved';
  update public.voice_windows set history_checked_at = 1900;
  update public.voice_call_sessions set duration = 1799 where session_id = visit;
  assert public.voice_pool_status() = 'available';
  update public.voice_windows set month_start = (today - interval '1 month')::date;
  assert public.voice_pool_status() = 'available';
end;
$$;

do $$
declare
  today date := date_trunc('month', now() at time zone 'UTC')::date;
  now_s bigint := floor(extract(epoch from now()));
  player uuid := gen_random_uuid();
  quiet uuid := gen_random_uuid();
  early uuid := gen_random_uuid();
  delayed uuid := gen_random_uuid();
  silent uuid := gen_random_uuid();
  visit uuid := gen_random_uuid();
  late_visit uuid := gen_random_uuid();
  quiet_visit uuid := gen_random_uuid();
  window_row record;
  totals record;
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  delete from public.voice_windows;

  -- Expired full grants that were never checked keep the account and the pool reserved.
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, admit_until)
    select today, gen_random_uuid(), 'EMPTY1', now_s - 300, 10800, now_s - 11080 from generate_series(1, 50);
  select sum(used) as used, sum(committed) as committed, sum(app_committed) as app_committed into totals
    from public.voice_window_usage(today, now_s, null);
  assert totals.used = 0 and totals.committed = 540000 and totals.app_committed = 540000;
  assert public.voice_pool_status() = 'reserved';
  assert public.reserve_metered_voice_window(player, 'NEXT01') is null;

  -- An empty check after the grace period settles each grant; repeating it changes nothing.
  for window_row in select grant_id, row_number() over () as n from public.voice_windows loop
    perform public.reconcile_voice_history(window_row.grant_id, '[]');
    perform public.reconcile_voice_history(window_row.grant_id, '[]');
    assert (select sum(app_committed) from public.voice_window_usage(today, now_s, null)) = (50 - window_row.n) * 10800;
  end loop;
  select sum(used) as used, sum(committed) as committed, sum(app_committed) as app_committed into totals
    from public.voice_window_usage(today, now_s, null);
  assert totals.used = 0 and totals.committed = 0 and totals.app_committed = 0;
  assert not exists (select from public.unsettled_voice_windows(player, true));
  assert public.voice_pool_status() = 'available';
  assert public.reserve_metered_voice_window(player, 'NEXT01')->>'claim_id' is not null;
  delete from public.voice_windows where account_id = player;

  -- An empty check before the grace period frees the account only; the pool and the queue keep the grant.
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, grant_id, admit_until)
    values (today, player, 'EARLY1', now_s + 1000, 1120, early, now_s - 100);
  perform public.reconcile_voice_history(early, '[]');
  perform public.reconcile_voice_history(early, '[]');
  select * into totals from public.voice_window_usage(today, now_s, player);
  assert totals.used = 0 and totals.committed = 0 and totals.app_committed = 1120;
  update public.voice_windows set history_checked_at = now_s - 60 where grant_id = early;
  assert exists (select from public.unsettled_voice_windows(player, false) where grant_id = early);

  -- Once the grant ends and a check lands after the grace period, the pool lets go and the queue drops it.
  update public.voice_windows set expires_at = now_s - 200, admit_until = now_s - 1300 where grant_id = early;
  perform public.reconcile_voice_history(early, '[]');
  select * into totals from public.voice_window_usage(today, now_s, player);
  assert totals.used = 0 and totals.committed = 0 and totals.app_committed = 0;
  assert not exists (select from public.unsettled_voice_windows(player, false) where grant_id = early);

  -- Usage that appears after settlement counts once, from the provider or from a late join and leave.
  for i in 1..2 loop
    perform public.reconcile_voice_history(early, jsonb_build_array(
      jsonb_build_object('session_id', visit, 'joined_at', now_s - 1310, 'duration', 450)));
    select * into totals from public.voice_window_usage(today, now_s, player);
    assert totals.used = 450 and totals.committed = 450 and totals.app_committed = 450;
  end loop;
  perform public.record_voice_participation(player, 'EARLY1', late_visit, now_s - 1305, null);
  select * into totals from public.voice_window_usage(today, now_s, player);
  assert totals.committed = 1120 and totals.app_committed = 1120;
  assert exists (select from public.unsettled_voice_windows(player, false) where grant_id = early);
  for i in 1..2 loop
    perform public.record_voice_participation(player, 'EARLY1', late_visit, now_s - 1305, 100);
    select * into totals from public.voice_window_usage(today, now_s, player);
    assert totals.used = 550 and totals.committed = 550 and totals.app_committed = 550;
  end loop;
  delete from public.voice_windows where account_id = player;

  -- A join that arrives between an early check and settlement keeps the pool funded and counts once.
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, grant_id, admit_until)
    values (today, player, 'DELAY1', now_s + 1000, 1120, delayed, now_s - 100);
  perform public.reconcile_voice_history(delayed, '[]');
  assert (select app_committed from public.voice_window_usage(today, now_s, player)) = 1120;
  assert public.record_voice_participation(player, 'DELAY1', visit, now_s - 110, null) = delayed;
  select * into totals from public.voice_window_usage(today, now_s, player);
  assert totals.used = 0 and totals.committed = 1120 and totals.app_committed = 1120;
  for i in 1..2 loop
    perform public.reconcile_voice_history(delayed, jsonb_build_array(
      jsonb_build_object('session_id', visit, 'joined_at', now_s - 110, 'duration', 300)));
    perform public.record_voice_participation(player, 'DELAY1', visit, now_s - 110, 300);
    select * into totals from public.voice_window_usage(today, now_s, player);
    assert totals.used = 300 and totals.committed = 300 and totals.app_committed = 300;
  end loop;
  assert (select count(*) from public.voice_call_sessions where grant_id = delayed) = 1;
  assert public.voice_balance(player)->>'remainingSeconds' = '10500';

  -- A join with no leave and no provider record keeps the pool reserve; the late leave settles it once.
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds, grant_id, admit_until)
    values (today, quiet, 'SILENT', now_s - 300, 1220, silent, now_s - 1500);
  perform public.record_voice_participation(quiet, 'SILENT', quiet_visit, now_s - 1510, null, 40);
  perform public.reconcile_voice_history(silent, '[]');
  select * into totals from public.voice_window_usage(today, now_s, quiet);
  assert totals.used = 40 and totals.committed = 40 and totals.app_committed = 1220;
  assert not exists (select from public.unsettled_voice_windows(quiet, false) where grant_id = silent);
  for i in 1..2 loop
    perform public.record_voice_participation(quiet, 'SILENT', quiet_visit, now_s - 1510, 500);
    select * into totals from public.voice_window_usage(today, now_s, quiet);
    assert totals.used = 500 and totals.committed = 500 and totals.app_committed = 500;
  end loop;

  -- Last month's unsettled grants never count against this month, and reserving drops them for good.
  update public.voice_windows set month_start = (today - interval '1 month')::date, history_checked_at = null,
    admit_until = null where room_code = 'EMPTY1';
  insert into public.voice_windows(month_start, account_id, room_code, expires_at, reserved_seconds)
    select (today - interval '1 month')::date, gen_random_uuid(), 'OLDMON', now_s - 300, 10800
    from generate_series(1, 50);
  assert public.voice_pool_status() = 'available';
  assert public.reserve_metered_voice_window(gen_random_uuid(), 'NEWMON')->>'claim_id' is not null;
  assert not exists (select from public.voice_windows where month_start < today);
end;
$$;

rollback;

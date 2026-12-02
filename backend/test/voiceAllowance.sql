\set ON_ERROR_STOP on
begin;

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
    perform public.reserve_voice_window(player, 'ABC123-bad-suffix');
    raise exception 'malformed voice room key was accepted';
  exception when check_violation then
    null;
  end;
  reservation := public.reserve_voice_window(player, roster_a);
  assert public.finish_voice_window((reservation->>'claim_id')::uuid, true);
  assert public.reserve_voice_window(player, roster_a) = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
  reservation := public.reserve_voice_window(player, roster_b);
  assert (reservation->>'claim_id') is not null;
  assert public.finish_voice_window((reservation->>'claim_id')::uuid, true);
  assert (select count(*) from public.voice_windows where account_id = player) = 2;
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

  assert not has_function_privilege('anon', 'public.reserve_voice_window(uuid,text)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.reserve_voice_window(uuid,text)', 'EXECUTE');
  assert not has_function_privilege('anon', 'public.finish_voice_window(uuid,boolean)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.finish_voice_window(uuid,boolean)', 'EXECUTE');
  assert not has_table_privilege('authenticated', 'public.voice_windows', 'SELECT');

  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds, claim_id, claim_until) values
    ((current_month - interval '1 month')::date, player, 'ABC123', 1, 1800, null, null),
    (current_month, player, 'ABC123', 1, 1800, null, null),
    (current_month, player, 'ABC123', 2, 1723, null, null),
    (current_month, player, 'ABC123', next_month_epoch, 1800, abandoned_claim, 1);

  set local role service_role;
  reservation := public.reserve_voice_window(player, 'ABC123');
  failed_claim := (reservation->>'claim_id')::uuid;
  assert failed_claim is not null and (reservation->>'expires_at')::bigint <= next_month_epoch;
  assert public.reserve_voice_window(player, 'ABC123') = '{"retry":true}'::jsonb;
  assert not public.finish_voice_window(abandoned_claim, true);
  assert public.finish_voice_window(failed_claim, false);
  assert (select sum(reserved_seconds) from public.voice_windows where account_id = player) = 3523;

  reservation := public.reserve_voice_window(player, 'ABC123');
  retry_claim := (reservation->>'claim_id')::uuid;
  assert retry_claim is not null and retry_claim <> failed_claim;
  assert not public.finish_voice_window(failed_claim, false);
  assert public.finish_voice_window(retry_claim, true);
  assert not public.finish_voice_window(retry_claim, false);
  assert public.reserve_voice_window(player, 'ABC123') = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
  assert (select sum(reserved_seconds) from public.voice_windows where account_id = player) = 3600;
  assert public.reserve_voice_window(player, 'ABC124') is null;

  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
    select current_month, gen_random_uuid(), 'ABC125', 1, 1800
    from generate_series(1, 297);
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
    values (current_month, filler, 'ABC125', 1, 1783);
  assert public.reserve_voice_window(rival, 'ABC123') is null;
  update public.voice_windows set reserved_seconds = 1723 where account_id = filler;

  assert public.reserve_voice_window(rival, 'ABC123') is not null;
  assert (select reserved_seconds from public.voice_windows where account_id = rival) = 77;
  assert (select sum(reserved_seconds) from public.voice_windows) = 540000;
  assert public.reserve_voice_window(rival, 'ABC124') is null;
  assert public.reserve_voice_window(player, 'ABC123') = jsonb_set(reservation, '{claim_id}', 'null'::jsonb);
end;
$$;

rollback;

\set ON_ERROR_STOP on
begin;

do $$
declare
  player uuid := gen_random_uuid();
  rival uuid := gen_random_uuid();
  current_month date := date_trunc('month', clock_timestamp() at time zone 'UTC')::date;
  next_month_epoch bigint := extract(epoch from current_month + interval '1 month');
  expiry bigint;
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  delete from public.voice_windows;

  assert not has_function_privilege('anon', 'public.reserve_voice_window(uuid,text)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.reserve_voice_window(uuid,text)', 'EXECUTE');
  assert not has_table_privilege('authenticated', 'public.voice_windows', 'SELECT');

  insert into public.voice_windows values
    ((current_month - interval '1 month')::date, player, 'ABC123', 1, 1800),
    (current_month, player, 'ABC123', 1, 1800),
    (current_month, player, 'ABC123', 2, 1783);

  set local role service_role;
  expiry := public.reserve_voice_window(player, 'ABC123');
  assert expiry is not null and expiry <= next_month_epoch;
  assert public.reserve_voice_window(player, 'ABC123') = expiry;
  assert (select sum(reserved_seconds) from public.voice_windows where account_id = player) = 3600;
  assert public.reserve_voice_window(player, 'ABC124') is null;

  insert into public.voice_windows
    select current_month, gen_random_uuid(), 'ABC125', 1, 1800
    from generate_series(1, 297);
  insert into public.voice_windows values (current_month, gen_random_uuid(), 'ABC125', 1, 1783);

  assert public.reserve_voice_window(rival, 'ABC123') is not null;
  assert (select reserved_seconds from public.voice_windows where account_id = rival) = 17;
  assert (select sum(reserved_seconds) from public.voice_windows) = 540000;
  assert public.reserve_voice_window(rival, 'ABC124') is null;
  assert public.reserve_voice_window(player, 'ABC123') = expiry;
end;
$$;

rollback;

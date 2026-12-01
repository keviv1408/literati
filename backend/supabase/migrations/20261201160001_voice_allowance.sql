create table public.voice_windows (
  month_start date not null,
  account_id uuid not null,
  room_code text not null check (room_code ~ '^[A-Z0-9]{6}$'),
  expires_at bigint not null,
  reserved_seconds integer not null check (reserved_seconds between 1 and 1800),
  primary key (month_start, account_id, room_code, expires_at)
);

alter table public.voice_windows enable row level security;
revoke all on table public.voice_windows from public, anon, authenticated;
grant select, insert, delete on table public.voice_windows to service_role;

create function public.reserve_voice_window(p_account_id uuid, p_room_code text)
returns bigint
language plpgsql
security invoker
strict
set search_path = ''
as $$
declare
  player_monthly_seconds constant integer := 60 * 60;
  app_monthly_seconds constant integer := 9000 * 60;
  window_seconds constant integer := 30 * 60;
  now_utc timestamp;
  now_seconds bigint;
  period_start date;
  period_end_seconds bigint;
  expiry bigint;
  app_used bigint;
  player_used bigint;
  grant_seconds integer;
begin
  -- Serialize reservations across all accounts because they share one allowance.
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));

  now_utc := clock_timestamp() at time zone 'UTC';
  now_seconds := floor(extract(epoch from now_utc));
  period_start := date_trunc('month', now_utc)::date;
  period_end_seconds := extract(epoch from (period_start + interval '1 month'));

  select max(expires_at) into expiry
  from public.voice_windows
  where month_start = period_start
    and account_id = p_account_id
    and room_code = p_room_code
    and expires_at > now_seconds;

  if expiry is not null then
    return expiry;
  end if;

  delete from public.voice_windows where month_start < period_start;

  select coalesce(sum(reserved_seconds), 0),
         coalesce(sum(reserved_seconds) filter (where account_id = p_account_id), 0)
    into app_used, player_used
    from public.voice_windows
   where month_start = period_start;

  grant_seconds := least(window_seconds, app_monthly_seconds - app_used,
                         player_monthly_seconds - player_used, period_end_seconds - now_seconds);
  if grant_seconds <= 0 then
    return null;
  end if;

  expiry := now_seconds + grant_seconds;
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds)
  values (period_start, p_account_id, p_room_code, expiry, grant_seconds);

  return expiry;
end;
$$;

revoke all on function public.reserve_voice_window(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_voice_window(uuid, text) to service_role;

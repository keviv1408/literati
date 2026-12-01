create table public.voice_windows (
  month_start date not null,
  account_id uuid not null,
  room_code text not null check (room_code ~ '^[A-Z0-9]{6}$'),
  expires_at bigint not null,
  reserved_seconds integer not null check (reserved_seconds between 1 and 1800),
  claim_id uuid unique,
  claim_until bigint,
  check ((claim_id is null) = (claim_until is null)),
  primary key (month_start, account_id, room_code, expires_at)
);

alter table public.voice_windows enable row level security;
revoke all on table public.voice_windows from public, anon, authenticated;
grant select, insert, update, delete on table public.voice_windows to service_role;

create function public.reserve_voice_window(p_account_id uuid, p_room_code text)
returns jsonb
language plpgsql
security invoker
strict
set search_path = ''
as $$
declare
  player_monthly_seconds constant integer := 60 * 60;
  app_monthly_seconds constant integer := 9000 * 60;
  window_seconds constant integer := 30 * 60;
  minimum_window_seconds constant integer := 60;
  minimum_rejoin_seconds constant integer := 10;
  claim_seconds constant integer := 15;
  now_utc timestamp;
  now_seconds bigint;
  period_start date;
  period_end_seconds bigint;
  existing_window public.voice_windows%rowtype;
  app_used bigint;
  player_used bigint;
  grant_seconds integer;
  expiry bigint;
  new_claim_id uuid;
begin
  -- Serialize reservations across all accounts because they share one allowance.
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));

  now_utc := clock_timestamp() at time zone 'UTC';
  now_seconds := floor(extract(epoch from now_utc));
  period_start := date_trunc('month', now_utc)::date;
  period_end_seconds := extract(epoch from (period_start + interval '1 month'));

  -- An abandoned claim never handed a token to a player and can be reclaimed.
  delete from public.voice_windows where month_start < period_start or claim_until <= now_seconds;

  select * into existing_window
  from public.voice_windows
  where month_start = period_start
    and account_id = p_account_id
    and room_code = p_room_code
    and expires_at > now_seconds
  order by expires_at desc
  limit 1;

  if found then
    if existing_window.claim_id is not null or existing_window.expires_at - now_seconds < minimum_rejoin_seconds then
      return jsonb_build_object('retry', true);
    end if;
    return jsonb_build_object('expires_at', existing_window.expires_at, 'claim_id', null);
  end if;

  select coalesce(sum(reserved_seconds), 0),
         coalesce(sum(reserved_seconds) filter (where account_id = p_account_id), 0)
    into app_used, player_used
    from public.voice_windows
   where month_start = period_start;

  grant_seconds := least(window_seconds, app_monthly_seconds - app_used, player_monthly_seconds - player_used);
  if grant_seconds < minimum_window_seconds then
    return null;
  end if;
  grant_seconds := least(grant_seconds, period_end_seconds - now_seconds);
  if grant_seconds < minimum_window_seconds then
    return jsonb_build_object('retry', true);
  end if;

  expiry := now_seconds + grant_seconds;
  new_claim_id := gen_random_uuid();
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds, claim_id, claim_until)
  values (period_start, p_account_id, p_room_code, expiry, grant_seconds, new_claim_id, now_seconds + claim_seconds);

  return jsonb_build_object('expires_at', expiry, 'claim_id', new_claim_id);
end;
$$;

revoke all on function public.reserve_voice_window(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_voice_window(uuid, text) to service_role;

create function public.finish_voice_window(p_claim_id uuid, p_issued boolean)
returns boolean
language plpgsql
security invoker
strict
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));

  if p_issued then
    update public.voice_windows
    set claim_id = null, claim_until = null
    where claim_id = p_claim_id and claim_until > extract(epoch from clock_timestamp());
  else
    delete from public.voice_windows where claim_id = p_claim_id;
  end if;

  return found;
end;
$$;

revoke all on function public.finish_voice_window(uuid, boolean) from public, anon, authenticated;
grant execute on function public.finish_voice_window(uuid, boolean) to service_role;

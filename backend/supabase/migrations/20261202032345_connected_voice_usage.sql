alter table public.voice_windows
  drop constraint voice_windows_pkey,
  drop constraint voice_windows_reserved_seconds_check,
  add check (reserved_seconds between 1 and 1820),
  add column grant_id uuid primary key default gen_random_uuid(),
  add column admit_until bigint,
  add column history_checked_at bigint;
create index on public.voice_windows(month_start, account_id, room_code, expires_at);

create table public.voice_call_sessions (
  session_id uuid primary key,
  grant_id uuid not null references public.voice_windows(grant_id) on delete cascade,
  joined_at numeric not null,
  duration numeric check (duration >= 0),
  reported_duration numeric check (reported_duration >= 0),
  observed_seconds numeric not null default 0 check (observed_seconds >= 0)
);
create index on public.voice_call_sessions(grant_id);
alter table public.voice_call_sessions enable row level security;
revoke all on public.voice_call_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.voice_call_sessions to service_role;

create function public.record_voice_participation(
  p_account_id uuid, p_room_code text, p_session_id uuid, p_joined_at numeric, p_duration numeric,
  p_observed_seconds numeric default 0
) returns void language sql security invoker set search_path = '' as $$
  insert into public.voice_call_sessions as s (session_id, grant_id, joined_at, duration, observed_seconds)
  select p_session_id, w.grant_id, p_joined_at, p_duration, p_observed_seconds
  from public.voice_windows w
  where w.account_id = p_account_id and w.room_code = p_room_code
    and p_joined_at >= w.expires_at - w.reserved_seconds and p_joined_at < w.expires_at
  order by (w.expires_at - w.reserved_seconds) desc limit 1
  on conflict (session_id) do update set joined_at = excluded.joined_at,
    grant_id = excluded.grant_id, duration = coalesce(excluded.duration, s.duration),
    observed_seconds = greatest(s.observed_seconds, excluded.observed_seconds);
$$;

create function public.voice_window_usage(p_month date, p_now numeric, p_account_id uuid)
returns table (account_id uuid, used numeric, committed numeric, app_committed numeric)
language sql stable security invoker set search_path = '' as $$
  select w.account_id, usage.seconds,
    case when coalesce(w.admit_until, w.expires_at) >= p_now
      or (w.history_checked_at is null and (w.admit_until is null or calls.n = 0 or calls.missing_leave))
      then w.reserved_seconds else usage.seconds end,
    -- Unverified usage stays inside the app budget even after the player can join again.
    case when coalesce(w.admit_until, w.expires_at) >= p_now or calls.missing_leave or calls.n = 0
      then w.reserved_seconds else usage.seconds end
  from public.voice_windows w
  cross join lateral (
    select count(*) as n, bool_or(s.duration is null and s.reported_duration is null) as missing_leave,
      sum(coalesce(s.duration, greatest(s.reported_duration, s.observed_seconds))) as seconds
    from public.voice_call_sessions s where s.grant_id = w.grant_id
  ) calls
  cross join lateral (
    select case when w.claim_id is not null then 0
      when w.admit_until is null and w.history_checked_at is null then w.reserved_seconds
      else least(w.reserved_seconds, coalesce(calls.seconds, 0)) end as seconds
  ) usage
  where w.month_start = p_month and (p_account_id is null or w.account_id = p_account_id)
    and (w.claim_until is null or w.claim_until > p_now);
$$;

create function public.voice_balance(p_account_id uuid) returns jsonb
language sql stable strict security invoker set search_path = '' as $$
  select jsonb_build_object('remainingSeconds', greatest(0, floor(3600 - coalesce(sum(used), 0))),
    'totalSeconds', 3600)
  from public.voice_window_usage(date_trunc('month', now() at time zone 'UTC')::date, extract(epoch from now()), p_account_id);
$$;

create function public.reserve_metered_voice_window(p_account_id uuid, p_room_code text, p_legacy_token boolean default false)
returns jsonb language plpgsql security invoker strict set search_path = '' as $$
declare
  now_seconds bigint;
  period_start date;
  month_end bigint;
  existing public.voice_windows%rowtype;
  admission_seconds constant integer := 20;
  final_window_seconds constant integer := 60;
  grant_seconds integer;
  admission bigint;
  expiry bigint;
  claim uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtext('literati.reserve_voice_window'));
  now_seconds := floor(extract(epoch from clock_timestamp()));
  period_start := date_trunc('month', to_timestamp(now_seconds) at time zone 'UTC')::date;
  month_end := extract(epoch from period_start + interval '1 month');
  delete from public.voice_windows where month_start < period_start or claim_until <= now_seconds;

  select * into existing from public.voice_windows
  where month_start = period_start and account_id = p_account_id and room_code = p_room_code
    and coalesce(admit_until, expires_at) > now_seconds
  order by expires_at desc limit 1;
  if found then
    admission := coalesce(existing.admit_until, existing.expires_at);
    if existing.claim_id is not null or (admission < existing.expires_at and admission - now_seconds < 2) then
      return jsonb_build_object('retry', true);
    end if;
    if p_legacy_token and admission < existing.expires_at then
      -- Older servers eject at token expiry, so their rejoin must keep the full window funded.
      update public.voice_windows set admit_until = existing.expires_at where grant_id = existing.grant_id;
      return jsonb_build_object('expires_at', existing.expires_at, 'claim_id', null);
    end if;
    return jsonb_build_object('expires_at', admission, 'claim_id', null)
      || jsonb_strip_nulls(jsonb_build_object('call_seconds', nullif(existing.expires_at - existing.admit_until, 0)));
  end if;

  select least(case when p_legacy_token then 1800 else 1820 end, 540000 - ceil(coalesce(sum(app_committed), 0)),
    3600 - ceil(coalesce(sum(committed) filter (where account_id = p_account_id), 0)),
    month_end - now_seconds)
  into grant_seconds from public.voice_window_usage(period_start, now_seconds, null);
  if grant_seconds <= 0 then return null; end if;

  if p_legacy_token then
    admission := now_seconds + grant_seconds;
  elsif grant_seconds < final_window_seconds + admission_seconds then
    -- An absolute cutoff makes the last minute usable without reserving another admission period.
    grant_seconds := least(grant_seconds, final_window_seconds);
    admission := now_seconds + grant_seconds;
  else
    admission := now_seconds + admission_seconds;
  end if;
  expiry := now_seconds + grant_seconds;
  insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds,
    grant_id, admit_until, claim_id, claim_until)
  values (period_start, p_account_id, p_room_code, expiry, grant_seconds,
    claim, admission, claim, least(admission, now_seconds + 15));
  return jsonb_build_object('expires_at', admission, 'claim_id', claim)
    || jsonb_strip_nulls(jsonb_build_object('call_seconds', nullif(expiry - admission, 0)));
end;
$$;

create or replace function public.reserve_voice_window(p_account_id uuid, p_room_code text)
returns jsonb language sql security invoker strict set search_path = '' as $$
  select public.reserve_metered_voice_window(p_account_id, p_room_code, true);
$$;

revoke all on function public.reserve_metered_voice_window(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.reserve_metered_voice_window(uuid,text,boolean) to service_role;

revoke all on function public.record_voice_participation(uuid,text,uuid,numeric,numeric,numeric),
  public.voice_window_usage(date,numeric,uuid), public.voice_balance(uuid) from public, anon, authenticated;
grant execute on function public.record_voice_participation(uuid,text,uuid,numeric,numeric,numeric),
  public.voice_window_usage(date,numeric,uuid), public.voice_balance(uuid) to service_role;

create function public.unsettled_voice_windows(p_account_id uuid, p_include_others boolean)
returns table (grant_id uuid, account_id uuid, room_code text, started_at bigint, expires_at bigint)
language sql stable strict security invoker set search_path = '' as $$
  select w.grant_id, w.account_id, w.room_code, w.expires_at - w.reserved_seconds, w.expires_at
  from public.voice_windows w
  where w.month_start = date_trunc('month', now() at time zone 'UTC')::date
    and (p_include_others or w.account_id = p_account_id)
    and w.claim_id is null and coalesce(w.admit_until, w.expires_at) < extract(epoch from now()) - 30
    and (w.history_checked_at is null or (w.history_checked_at < w.expires_at + 120
      and w.history_checked_at < extract(epoch from now()) - 30))
    and (w.admit_until is null or w.history_checked_at is not null
      or w.expires_at + 120 < extract(epoch from now())
      or not exists (select from public.voice_call_sessions s where s.grant_id = w.grant_id)
      or exists (select from public.voice_call_sessions s where s.grant_id = w.grant_id and s.duration is null))
  order by (w.account_id = p_account_id) desc, w.expires_at limit 4;
$$;
revoke all on function public.unsettled_voice_windows(uuid,boolean) from public, anon, authenticated;
grant execute on function public.unsettled_voice_windows(uuid,boolean) to service_role;

create function public.reconcile_voice_history(p_grant_id uuid, p_calls jsonb)
returns void language plpgsql security invoker strict set search_path = '' as $$
declare
  target public.voice_windows%rowtype;
begin
  select * into target from public.voice_windows where grant_id = p_grant_id for update;
  if not found then return; end if;

  insert into public.voice_call_sessions as s (session_id, grant_id, joined_at, reported_duration)
  select c.session_id, matched.grant_id, c.joined_at, c.duration
  from jsonb_to_recordset(p_calls) as c(session_id uuid, joined_at numeric, duration numeric)
  cross join lateral (
    select w.grant_id from public.voice_windows w
    where w.account_id = target.account_id and w.room_code = target.room_code
      and c.joined_at >= w.expires_at - w.reserved_seconds - 15
      and c.joined_at < w.expires_at
    order by (c.joined_at >= w.expires_at - w.reserved_seconds) desc,
      (w.expires_at - w.reserved_seconds) desc limit 1
  ) matched
  where matched.grant_id = p_grant_id
  on conflict (session_id) do update set reported_duration = greatest(s.reported_duration, excluded.reported_duration)
    where s.duration is null;
  update public.voice_windows set history_checked_at = floor(extract(epoch from clock_timestamp()))
  where grant_id = target.grant_id;
end;
$$;
revoke all on function public.reconcile_voice_history(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.reconcile_voice_history(uuid,jsonb) to service_role;

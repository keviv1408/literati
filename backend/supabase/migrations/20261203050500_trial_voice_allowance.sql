alter table public.voice_windows
  drop constraint voice_windows_reserved_seconds_check,
  add constraint voice_windows_reserved_seconds_check check (reserved_seconds > 0);

create or replace function public.record_voice_participation(
  p_account_id uuid, p_room_code text, p_session_id uuid, p_joined_at numeric, p_duration numeric,
  p_observed_seconds numeric default 0
) returns uuid language sql security invoker set search_path = '' as $$
  with matched as (
    select w.grant_id from public.voice_windows w
    where w.account_id = p_account_id and w.room_code = p_room_code
      and p_joined_at >= w.expires_at - w.reserved_seconds and p_joined_at < w.expires_at
    order by (w.expires_at - w.reserved_seconds) desc limit 1 for update
  ), visit as (
    insert into public.voice_call_sessions as s (session_id, grant_id, joined_at, duration, observed_seconds)
    select p_session_id, grant_id, p_joined_at, p_duration, p_observed_seconds from matched
    on conflict (session_id) do update set joined_at = excluded.joined_at, grant_id = excluded.grant_id,
      duration = coalesce(excluded.duration, s.duration),
      observed_seconds = greatest(s.observed_seconds, excluded.observed_seconds, s.reported_duration),
      -- A live participant can already appear in a partial provider meeting report.
      reported_duration = case when excluded.observed_seconds > 0 and s.duration is null then null else s.reported_duration end
    returning grant_id, duration, reported_duration
  ), reopen as (
    update public.voice_windows w set history_checked_at = null from visit
    where w.grant_id = visit.grant_id and visit.duration is null and visit.reported_duration is null
      and w.history_checked_at is not null
  )
  select grant_id from visit;
$$;

create or replace function public.voice_balance(p_account_id uuid) returns jsonb
language sql stable strict security invoker set search_path = '' as $$
  select jsonb_build_object('remainingSeconds', greatest(0, floor(180 * 60 - coalesce(sum(used), 0))),
    'totalSeconds', 180 * 60, 'poolStatus', public.voice_pool_status())
  from public.voice_window_usage(date_trunc('month', now() at time zone 'UTC')::date, extract(epoch from now()), p_account_id);
$$;

create or replace function public.reserve_metered_voice_window(p_account_id uuid, p_room_code text, p_legacy_token boolean default false)
returns jsonb language plpgsql security invoker strict set search_path = '' as $$
declare
  now_seconds bigint;
  period_start date;
  month_end bigint;
  existing public.voice_windows%rowtype;
  admission_seconds constant integer := 20;
  minimum_elapsed_seconds constant integer := 60;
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
      admission := existing.expires_at;
      update public.voice_windows set admit_until = admission where grant_id = existing.grant_id;
    end if;
    return jsonb_build_object('expires_at', admission, 'claim_id', null)
      || jsonb_strip_nulls(jsonb_build_object('call_seconds', nullif(existing.expires_at - admission, 0)));
  end if;

  select least(9000 * 60 - ceil(coalesce(sum(app_committed), 0)),
    180 * 60 - ceil(coalesce(sum(committed) filter (where account_id = p_account_id), 0)),
    month_end - now_seconds)
  into grant_seconds from public.voice_window_usage(period_start, now_seconds, null);
  if grant_seconds <= 0 then return null; end if;

  if p_legacy_token then
    admission := now_seconds + grant_seconds;
  elsif grant_seconds < minimum_elapsed_seconds + admission_seconds then
    -- An absolute cutoff makes short balances usable without reserving another admission period.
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

create function public.voice_pool_status() returns text
language plpgsql stable security invoker set search_path = '' as $$
declare
  month_utc date := date_trunc('month', now() at time zone 'UTC')::date;
  pool_seconds constant integer := 9000 * 60;
  confirmed numeric;
begin
  -- Reservations bound usage from above, so most lobby reads can skip the session table.
  if (select coalesce(sum(reserved_seconds), 0) from public.voice_windows where month_start = month_utc) < pool_seconds then
    return 'available';
  end if;
  if (select ceil(coalesce(sum(app_committed), 0)) from public.voice_window_usage(month_utc, extract(epoch from now()), null)) < pool_seconds then
    return 'available';
  end if;

  -- Legacy windows without history can count as fully used in the personal balance.
  select coalesce(sum(visit.seconds), 0) into confirmed from (
    select least(w.reserved_seconds, sum(coalesce(s.duration, greatest(s.reported_duration, s.observed_seconds)))) as seconds
    from public.voice_windows w join public.voice_call_sessions s using (grant_id)
    where w.month_start = month_utc and w.claim_id is null
    group by w.grant_id
  ) visit;
  return case when confirmed >= pool_seconds then 'exhausted' else 'reserved' end;
end;
$$;

revoke all on function public.voice_pool_status() from public, anon, authenticated;
grant execute on function public.voice_pool_status() to service_role;

create or replace function public.voice_balance(p_account_id uuid) returns jsonb
language sql stable strict security invoker set search_path = '' as $$
  select jsonb_build_object('remainingSeconds', greatest(0, floor(3600 - coalesce(sum(used), 0))),
    'totalSeconds', 3600, 'poolStatus', public.voice_pool_status())
  from public.voice_window_usage(date_trunc('month', now() at time zone 'UTC')::date, extract(epoch from now()), p_account_id);
$$;

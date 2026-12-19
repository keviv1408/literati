create or replace function public.voice_window_usage(p_month date, p_now numeric, p_account_id uuid)
returns table (account_id uuid, used numeric, committed numeric, app_committed numeric)
language sql stable security invoker set search_path = '' as $$
  select w.account_id, usage.seconds,
    case when coalesce(w.admit_until, w.expires_at) >= p_now
      or (w.history_checked_at is null and (w.admit_until is null or calls.n = 0 or calls.missing_leave))
      then w.reserved_seconds else usage.seconds end,
    -- Provider history can still arrive until the grace check, so an empty grant keeps the pool until it leaves the queue.
    case when coalesce(w.admit_until, w.expires_at) >= p_now or calls.missing_leave
      or (calls.n = 0 and (w.history_checked_at is null or w.history_checked_at < w.expires_at + 120))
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

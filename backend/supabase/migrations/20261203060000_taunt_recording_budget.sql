create table public.taunt_recording_budget (
  token uuid primary key,
  reserved_at timestamptz not null,
  credits bigint not null check (credits >= 0),
  settled boolean not null default false
);
create index taunt_recording_budget_expiry on public.taunt_recording_budget (reserved_at);
alter table public.taunt_recording_budget enable row level security;
revoke all on public.taunt_recording_budget from public, anon, authenticated;
grant select, insert, update, delete on public.taunt_recording_budget to service_role;

create or replace function public.begin_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_text text, p_avatar_id text, p_token uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_month date := date_trunc('month', timezone('UTC', now()))::date;
  saved public.user_taunts%rowtype;
  reservation_time timestamptz;
  reservation_credits constant integer := 60;
begin
  if p_user_id is null or p_outcome is null or p_outcome not in ('given','denied')
    or p_slot is null or p_slot not in (0,1) or p_token is null
    or p_text is null or char_length(p_text) > 30 or p_text <> btrim(p_text) or p_text ~ '[[:cntrl:]]'
    or p_avatar_id is null or not public.can_use_taunt_avatar(p_user_id, p_avatar_id) then
    raise exception 'Invalid taunt parameters' using errcode = '22023';
  end if;
  insert into public.user_taunts (user_id, outcome, slot)
    values (p_user_id, p_outcome, p_slot) on conflict do nothing;
  select * into saved from public.user_taunts
    where user_id = p_user_id and outcome = p_outcome and slot = p_slot for update;
  if saved.generation_month <> current_month then
    update public.user_taunts set generation_month=current_month, generation_count=0
      where user_id=p_user_id and outcome=p_outcome and slot=p_slot;
    saved.generation_count := 0;
  end if;
  if saved.pending_until > now() then
    return jsonb_build_object('status', 'busy', 'previous_path', saved.audio_path);
  end if;
  if p_text = '' then
    if saved.audio_path is not null then
      insert into public.retired_taunt_audio(user_id,audio_path) values(p_user_id,saved.audio_path)
        on conflict (audio_path) do update set retired_at=now();
    end if;
    update public.user_taunts set text='', avatar_id=null, audio_path=null, pending_token=null, pending_until=null
      where user_id=p_user_id and outcome=p_outcome and slot=p_slot;
    return jsonb_build_object('status', 'cleared', 'previous_path', saved.audio_path);
  end if;
  if saved.text = p_text and saved.avatar_id = p_avatar_id and saved.audio_path is not null then
    return jsonb_build_object('status', 'unchanged', 'previous_path', saved.audio_path);
  end if;
  if saved.generation_count >= 4 then
    return jsonb_build_object('status', 'quota', 'previous_path', saved.audio_path);
  end if;
  perform pg_advisory_xact_lock(hashtext('literati.taunt_recording_budget'));
  reservation_time := clock_timestamp();
  delete from public.taunt_recording_budget where reserved_at <= reservation_time - interval '744 hours';
  if (select coalesce(sum(credits), 0) from public.taunt_recording_budget) + reservation_credits > 30000 then
    return jsonb_build_object('status', 'site_quota');
  end if;
  insert into public.taunt_recording_budget (token, reserved_at, credits)
    values (p_token, reservation_time, reservation_credits) on conflict do nothing;
  if not found then return jsonb_build_object('status', 'busy'); end if;
  update public.user_taunts set pending_token=p_token, pending_until=reservation_time+interval '2 minutes'
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot;
  return jsonb_build_object('status', 'reserved', 'budget_reserved', true, 'previous_path', saved.audio_path);
end;
$$;

create function public.settle_taunt_credits(p_token uuid, p_credits bigint) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if p_credits is null or p_credits < 0 then
    raise exception 'Invalid recording cost' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('literati.taunt_recording_budget'));
  update public.taunt_recording_budget set credits=p_credits, settled=true where token=p_token and not settled;
end;
$$;
revoke all on function public.settle_taunt_credits(uuid,bigint) from public, anon, authenticated;
grant execute on function public.settle_taunt_credits(uuid,bigint) to service_role;

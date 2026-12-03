begin;

alter table public.user_taunts drop constraint user_taunts_slot_check,
  add constraint user_taunts_slot_check check (slot >= 0),
  add column pending_text text,
  add column pending_avatar_id text
  check (pending_avatar_id is null or (pending_token is not null and pending_avatar_id ~ '^avatar-([1-9]|1[0-6])$'));

create table public.user_avatar_taunts (
  user_id uuid not null,
  avatar_id text not null check (avatar_id ~ '^avatar-([1-9]|1[0-6])$'),
  outcome text not null,
  slot integer not null,
  text text not null check (char_length(text) between 1 and 30 and text = btrim(text) and text !~ '[[:cntrl:]]'),
  audio_path text not null check (audio_path like user_id::text || '/%.wav'),
  primary key (user_id, avatar_id, outcome, slot),
  foreign key (user_id, outcome, slot) references public.user_taunts (user_id, outcome, slot) on delete cascade
);

alter table public.user_avatar_taunts enable row level security;
revoke all on public.user_avatar_taunts from public, anon, authenticated;
grant select on public.user_avatar_taunts to authenticated;
grant select, insert, update, delete on public.user_avatar_taunts to service_role;
create policy user_avatar_taunts_read_own on public.user_avatar_taunts for select to authenticated
  using ((select auth.uid()) = user_id);

insert into public.user_avatar_taunts (user_id, avatar_id, outcome, slot, text, audio_path)
select user_id, avatar_id, outcome, slot, text, audio_path
from public.user_taunts where audio_path is not null;

create table public.user_taunt_monthly_usage (
  user_id uuid primary key references auth.users(id) on delete cascade,
  generation_month date not null default date_trunc('month', timezone('UTC', now()))::date,
  generation_count integer not null default 0 check (generation_count >= 0)
);
alter table public.user_taunt_monthly_usage enable row level security;
revoke all on public.user_taunt_monthly_usage from public, anon, authenticated;
grant select on public.user_taunt_monthly_usage to authenticated;
grant select, insert, update on public.user_taunt_monthly_usage to service_role;
create policy user_taunt_monthly_usage_read_own on public.user_taunt_monthly_usage for select to authenticated
  using ((select auth.uid()) = user_id);

insert into public.user_taunt_monthly_usage (user_id, generation_count)
select user_id, coalesce(sum(generation_count) filter (
  where generation_month = date_trunc('month', timezone('UTC', now()))::date
), 0)
from public.user_taunts group by user_id;

create or replace function public.begin_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_text text, p_avatar_id text, p_token uuid
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  actual_slot integer := p_slot;
  usage public.user_taunt_monthly_usage%rowtype;
  recording public.user_avatar_taunts%rowtype;
  current_month date;
  remaining integer;
  reservation_time timestamptz;
  reservation_credits constant integer := 60;
begin
  if p_user_id is null or p_outcome is null or p_outcome not in ('given','denied')
    or p_slot is null or p_slot < -1 or p_token is null or (p_slot=-1 and p_text='')
    or p_text is null or char_length(p_text) > 30 or p_text <> btrim(p_text) or p_text ~ '[[:cntrl:]]'
    or p_avatar_id is null or not public.can_use_taunt_avatar(p_user_id, p_avatar_id) then
    raise exception 'Invalid taunt parameters' using errcode = '22023';
  end if;
  -- All writers take the account lock before assigning a slot or checking remaining capacity.
  insert into public.user_taunt_monthly_usage (user_id) values (p_user_id) on conflict do nothing;
  select * into strict usage from public.user_taunt_monthly_usage where user_id=p_user_id for update;
  current_month := date_trunc('month', timezone('UTC', clock_timestamp()))::date;
  remaining := case when usage.generation_month=current_month
    then greatest(0, 10-usage.generation_count) else 10 end;

  if p_slot = -1 then
    select * into recording from public.user_avatar_taunts
      where user_id=p_user_id and avatar_id=p_avatar_id and outcome=p_outcome and text=p_text
      order by slot limit 1;
    actual_slot := recording.slot;
  else
    select * into recording from public.user_avatar_taunts
      where user_id=p_user_id and avatar_id=p_avatar_id and outcome=p_outcome and slot=p_slot;
  end if;
  if exists (select from public.user_taunts where user_id=p_user_id and outcome=p_outcome
    and pending_until > clock_timestamp() and (slot=actual_slot or
      (p_slot=-1 and pending_avatar_id=p_avatar_id and pending_text=p_text))) then
    return jsonb_build_object('status','busy','previous_path',recording.audio_path);
  end if;

  if p_text = '' then
    if recording.audio_path is not null then
      delete from public.user_avatar_taunts
        where user_id=p_user_id and avatar_id=p_avatar_id and outcome=p_outcome and slot=actual_slot;
      insert into public.retired_taunt_audio(user_id,audio_path) values(p_user_id,recording.audio_path)
        on conflict (audio_path) do update set retired_at=now();
    end if;
    update public.user_taunts set text='', avatar_id=null, audio_path=null
      where user_id=p_user_id and outcome=p_outcome and slot=actual_slot;
    return jsonb_build_object('status','cleared','slot',actual_slot,'previous_path',recording.audio_path,
      'remaining',remaining,'generation_month',current_month);
  end if;
  if recording.text = p_text then
    -- Older servers read the shared slot again to build their save response.
    update public.user_taunts set text=recording.text, avatar_id=p_avatar_id, audio_path=recording.audio_path
      where user_id=p_user_id and outcome=p_outcome and slot=actual_slot and avatar_id is distinct from p_avatar_id;
    return jsonb_build_object('status','unchanged','slot',actual_slot,'previous_path',recording.audio_path,
      'remaining',remaining,'generation_month',current_month);
  end if;
  if p_slot > 1 and recording.slot is null then return jsonb_build_object('status','missing'); end if;
  if remaining = 0 then return jsonb_build_object('status','quota','previous_path',recording.audio_path); end if;
  if (select count(*) from public.user_taunts where user_id=p_user_id and pending_until > clock_timestamp()) >= remaining then
    return jsonb_build_object('status','busy');
  end if;
  perform pg_advisory_xact_lock(hashtext('literati.taunt_recording_budget'));
  reservation_time := clock_timestamp();
  delete from public.taunt_recording_budget where reserved_at <= reservation_time - interval '744 hours';
  if (select coalesce(sum(credits), 0) from public.taunt_recording_budget) + reservation_credits > 30000 then
    return jsonb_build_object('status','site_quota');
  end if;
  insert into public.taunt_recording_budget (token, reserved_at, credits)
    values (p_token, reservation_time, reservation_credits) on conflict do nothing;
  if not found then return jsonb_build_object('status','busy'); end if;

  if actual_slot is null then
    select coalesce(max(slot), -1)+1 into actual_slot from public.user_taunts where user_id=p_user_id and outcome=p_outcome;
  end if;
  insert into public.user_taunts (user_id,outcome,slot,pending_token,pending_until,pending_avatar_id,pending_text)
    values (p_user_id,p_outcome,actual_slot,p_token,reservation_time+interval '2 minutes',p_avatar_id,p_text)
    on conflict (user_id,outcome,slot) do update set pending_token=excluded.pending_token,
      pending_until=excluded.pending_until, pending_avatar_id=excluded.pending_avatar_id, pending_text=excluded.pending_text;
  return jsonb_build_object('status','reserved','slot',actual_slot,'budget_reserved',true,'previous_path',recording.audio_path);
end;
$$;

create or replace function public.complete_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_text text, p_avatar_id text, p_audio_path text, p_token uuid
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  usage public.user_taunt_monthly_usage%rowtype;
  current_month date;
  used integer;
  previous_path text;
begin
  if p_text is null or p_text = '' or char_length(p_text) > 30 or p_text <> btrim(p_text) or p_text ~ '[[:cntrl:]]'
    or p_avatar_id is null or not public.can_use_taunt_avatar(p_user_id, p_avatar_id)
    or p_audio_path is distinct from p_user_id::text || '/' || p_token::text || '.wav' then
    raise exception 'Invalid taunt recording' using errcode = '22023';
  end if;
  select * into usage from public.user_taunt_monthly_usage where user_id=p_user_id for update;
  if not found then return jsonb_build_object('status','stale'); end if;
  current_month := date_trunc('month', timezone('UTC', clock_timestamp()))::date;
  used := case when usage.generation_month=current_month then usage.generation_count else 0 end;
  if used >= 10 then return jsonb_build_object('status','stale'); end if;
  -- Leases issued before the migration have a token but no pending avatar or text.
  update public.user_taunts set text=p_text, avatar_id=p_avatar_id, audio_path=p_audio_path,
    generation_count=case when generation_month=current_month then least(4, generation_count+1) else 1 end,
    generation_month=current_month, pending_token=null, pending_until=null, pending_avatar_id=null, pending_text=null
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot and pending_token=p_token and pending_until > clock_timestamp()
      and (pending_avatar_id=p_avatar_id or pending_avatar_id is null) and (pending_text=p_text or pending_text is null);
  if not found then return jsonb_build_object('status','stale'); end if;

  select audio_path into previous_path from public.user_avatar_taunts
    where user_id=p_user_id and avatar_id=p_avatar_id and outcome=p_outcome and slot=p_slot;
  insert into public.user_avatar_taunts (user_id, avatar_id, outcome, slot, text, audio_path)
    values (p_user_id, p_avatar_id, p_outcome, p_slot, p_text, p_audio_path)
    on conflict (user_id, avatar_id, outcome, slot) do update set text=excluded.text, audio_path=excluded.audio_path;
  if previous_path is not null and previous_path <> p_audio_path then
    insert into public.retired_taunt_audio(user_id,audio_path) values(p_user_id,previous_path)
      on conflict (audio_path) do update set retired_at=now();
  end if;
  update public.user_taunt_monthly_usage set generation_month=current_month, generation_count=used+1 where user_id=p_user_id;
  return jsonb_build_object('status','saved','remaining',9-used,'generation_month',current_month);
end;
$$;

create or replace function public.cancel_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_token uuid
) returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  update public.user_taunts set pending_token=null, pending_until=null, pending_avatar_id=null, pending_text=null
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot and pending_token=p_token;
  return found;
end;
$$;

commit;

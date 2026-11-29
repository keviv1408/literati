create table public.user_taunts (
  user_id uuid not null references auth.users(id) on delete cascade,
  outcome text not null check (outcome in ('given', 'denied')),
  slot integer not null check (slot in (0, 1)),
  text text not null default '' check (char_length(text) <= 30 and text = btrim(text) and text !~ '[[:cntrl:]]'),
  avatar_id text check (avatar_id in ('avatar-1','avatar-2','avatar-3','avatar-4','avatar-5','avatar-6','avatar-7','avatar-8','avatar-9','avatar-10','avatar-11','avatar-12')),
  audio_path text,
  generation_month date not null default date_trunc('month', timezone('UTC', now()))::date,
  generation_count integer not null default 0 check (generation_count between 0 and 4),
  pending_token uuid,
  pending_until timestamptz,
  primary key (user_id, outcome, slot),
  check ((text = '' and avatar_id is null and audio_path is null) or (text <> '' and avatar_id is not null and audio_path is not null)),
  check ((pending_token is null) = (pending_until is null)),
  check (audio_path is null or audio_path like user_id::text || '/%.wav')
);

alter table public.user_taunts enable row level security;
revoke all on public.user_taunts from public, anon, authenticated;
grant select on public.user_taunts to authenticated;
grant all on public.user_taunts to service_role;
create policy user_taunts_read_own on public.user_taunts for select to authenticated
  using ((select auth.uid()) = user_id);

create table public.retired_taunt_audio (
  user_id uuid not null references auth.users(id) on delete cascade,
  audio_path text primary key,
  retired_at timestamptz not null default now(),
  check (audio_path like user_id::text || '/%.wav')
);
alter table public.retired_taunt_audio enable row level security;
revoke all on public.retired_taunt_audio from public, anon, authenticated;
grant all on public.retired_taunt_audio to service_role;
create index retired_taunt_audio_cleanup on public.retired_taunt_audio (user_id, retired_at);

create function public.begin_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_text text, p_avatar_id text, p_token uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_month date := date_trunc('month', timezone('UTC', now()))::date;
  saved public.user_taunts%rowtype;
begin
  if p_user_id is null or p_outcome is null or p_outcome not in ('given','denied')
    or p_slot is null or p_slot not in (0,1) or p_token is null
    or p_text is null or char_length(p_text) > 30 or p_text <> btrim(p_text) or p_text ~ '[[:cntrl:]]'
    or p_avatar_id is null or p_avatar_id not in ('avatar-1','avatar-2','avatar-3','avatar-4','avatar-5','avatar-6','avatar-7','avatar-8','avatar-9','avatar-10','avatar-11','avatar-12') then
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
  update public.user_taunts set pending_token=p_token, pending_until=now()+interval '2 minutes'
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot;
  return jsonb_build_object('status', 'reserved', 'previous_path', saved.audio_path);
end;
$$;

create function public.complete_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_text text, p_avatar_id text, p_audio_path text, p_token uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_month date := date_trunc('month', timezone('UTC', now()))::date;
  previous_path text;
  updated integer;
begin
  if p_text is null or p_text = '' or char_length(p_text) > 30 or p_text <> btrim(p_text) or p_text ~ '[[:cntrl:]]'
    or p_avatar_id is null or p_avatar_id not in ('avatar-1','avatar-2','avatar-3','avatar-4','avatar-5','avatar-6','avatar-7','avatar-8','avatar-9','avatar-10','avatar-11','avatar-12')
    or p_audio_path is distinct from p_user_id::text || '/' || p_token::text || '.wav' then
    raise exception 'Invalid taunt recording' using errcode = '22023';
  end if;
  select audio_path into previous_path from public.user_taunts
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot
      and pending_token=p_token and pending_until > now()
      and (generation_month<>current_month or generation_count<4) for update;
  if not found then return jsonb_build_object('status','stale'); end if;
  if previous_path is not null and previous_path <> p_audio_path then
    insert into public.retired_taunt_audio(user_id,audio_path) values(p_user_id,previous_path)
      on conflict (audio_path) do update set retired_at=now();
  end if;
  update public.user_taunts set text=p_text, avatar_id=p_avatar_id, audio_path=p_audio_path,
    generation_count=case when generation_month=current_month then generation_count+1 else 1 end,
    generation_month=current_month, pending_token=null, pending_until=null
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot
      and pending_token=p_token and pending_until > now()
      and (generation_month<>current_month or generation_count<4);
  get diagnostics updated = row_count;
  return jsonb_build_object('status', case when updated=1 then 'saved' else 'stale' end);
end;
$$;

create function public.cancel_taunt_save(
  p_user_id uuid, p_outcome text, p_slot integer, p_token uuid
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare updated integer;
begin
  update public.user_taunts set pending_token=null, pending_until=null
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot and pending_token=p_token;
  get diagnostics updated = row_count;
  return updated=1;
end;
$$;

revoke all on function public.begin_taunt_save(uuid,text,integer,text,text,uuid) from public, anon, authenticated;
revoke all on function public.complete_taunt_save(uuid,text,integer,text,text,text,uuid) from public, anon, authenticated;
revoke all on function public.cancel_taunt_save(uuid,text,integer,uuid) from public, anon, authenticated;
grant execute on function public.begin_taunt_save(uuid,text,integer,text,text,uuid) to service_role;
grant execute on function public.complete_taunt_save(uuid,text,integer,text,text,text,uuid) to service_role;
grant execute on function public.cancel_taunt_save(uuid,text,integer,uuid) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('custom-taunts', 'custom-taunts', true, 150000, array['audio/wav'])
  on conflict (id) do nothing;

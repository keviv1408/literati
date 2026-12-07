insert into public.reward_catalog (id, kind, games) values ('avatar-14', 'avatar', 15);

alter table public.user_taunts drop constraint user_taunts_avatar_id_check,
  add constraint user_taunts_avatar_id_check check (avatar_id ~ '^avatar-([1-9]|1[0-4])$');
create function public.can_use_taunt_avatar(owner uuid, avatar text) returns boolean
language sql stable set search_path = '' as $$
  select avatar ~ '^avatar-([1-9]|1[0-2])$' or exists (
    select from public.reward_catalog
    where kind='avatar' and id=avatar and games <= public.reward_total(owner)
  );
$$;
revoke all on function public.can_use_taunt_avatar(uuid,text) from public, anon, authenticated;
grant execute on function public.can_use_taunt_avatar(uuid,text) to service_role;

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
  update public.user_taunts set pending_token=p_token, pending_until=now()+interval '2 minutes'
    where user_id=p_user_id and outcome=p_outcome and slot=p_slot;
  return jsonb_build_object('status', 'reserved', 'previous_path', saved.audio_path);
end;
$$;

create or replace function public.complete_taunt_save(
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
    or p_avatar_id is null or not public.can_use_taunt_avatar(p_user_id, p_avatar_id)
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

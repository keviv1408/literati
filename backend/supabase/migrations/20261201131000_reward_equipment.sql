create table public.reward_catalog (
  id text primary key, kind text not null, games integer not null unique
);
insert into public.reward_catalog values ('last-train-home','deck',3), ('avatar-13','avatar',5);
alter table public.reward_catalog enable row level security;
create policy catalog_read on public.reward_catalog for select using (true);
revoke all on public.reward_catalog from public, anon, authenticated;
grant select on public.reward_catalog to service_role, anon, authenticated;

create table public.reward_reveals (
  account_id uuid references auth.users on delete cascade,
  reward_id text references public.reward_catalog,
  primary key(account_id,reward_id)
);
alter table public.reward_reveals enable row level security;
revoke all on public.reward_reveals from public, anon, authenticated;
grant select,insert on public.reward_reveals to service_role;
alter table public.user_profiles add column deck_id text not null default 'impossible-hotel';

revoke select on public.user_profiles from public, anon, authenticated;
grant select (id, display_name, avatar_id, created_at, updated_at, default_language)
  on public.user_profiles to anon, authenticated;

create function public.reward_total(owner uuid) returns bigint
language sql stable set search_path='' as $$
  select coalesce((select games_completed from public.user_stats where user_id=owner),0)
    + (select count(*) from public.reward_finishes where credited_account=owner and receipt is not null);
$$;
create function public.reward_progress(owner uuid) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('total', total, 'catalog', jsonb_agg(to_jsonb(c) order by games),
    'owned', coalesce(jsonb_agg(c.id order by games) filter(where games<=total),'[]'),
    'unseen', coalesce(jsonb_agg(c.id order by games) filter(where games<=total and r.reward_id is null),'[]'),
    'equipped', (select jsonb_build_object('avatarId',coalesce(avatar_id,'avatar-1'),'deckId',deck_id)
                 from public.user_profiles where id=owner))
  from public.reward_catalog c cross join public.reward_total(owner) total
  left join public.reward_reveals r on r.account_id=owner and r.reward_id=c.id group by total;
$$;
create function public.consume_reward_reveals(owner uuid) returns setof text
language sql set search_path='' as $$
  insert into public.reward_reveals select owner,id from public.reward_catalog
    where games<=public.reward_total(owner) order by games on conflict do nothing returning reward_id;
$$;
create function public.validate_reward_equipment() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.avatar_id is not null and new.avatar_id !~ '^avatar-([1-9]|1[0-2])$' and not exists (
    select from public.reward_catalog where kind='avatar' and id=new.avatar_id and games<=public.reward_total(new.id)
  ) then raise exception 'Avatar locked' using errcode='23514'; end if;
  if new.deck_id <> 'impossible-hotel' and not exists (
    select from public.reward_catalog where kind='deck' and id=new.deck_id and games<=public.reward_total(new.id)
  ) then raise exception 'Deck locked' using errcode='23514'; end if;
  return new;
end $$;
create trigger validate_reward_equipment before insert or update of avatar_id,deck_id on public.user_profiles
  for each row execute function public.validate_reward_equipment();
revoke all on function public.reward_progress(uuid),public.reward_total(uuid),public.consume_reward_reveals(uuid)
  from public,anon,authenticated;
grant execute on function public.reward_progress(uuid),public.reward_total(uuid),public.consume_reward_reveals(uuid) to service_role;
revoke insert,update,delete,truncate,references,trigger on public.user_profiles from public,anon,authenticated;
grant update(display_name,avatar_id,default_language,deck_id) on public.user_profiles to authenticated;
create or replace function public.initialize_user_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.user_profiles (id, display_name, avatar_id)
  values (
    new.id,
    left(coalesce(
      nullif(trim(new.raw_user_meta_data->>'display_name'), ''),
      nullif(trim(new.raw_user_meta_data->>'full_name'), ''),
      nullif(trim(new.raw_user_meta_data->>'name'), ''),
      nullif(split_part(new.email, '@', 1), ''),
      'Player'
    ), 20),
    case when new.raw_user_meta_data->>'avatar_id' ~ '^avatar-([1-9]|1[0-2])$' then new.raw_user_meta_data->>'avatar_id' else 'avatar-1' end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;


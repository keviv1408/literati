insert into public.reward_catalog (id, kind, games) values ('impossible-hotel', 'deck', 1);

alter table public.user_profiles alter column deck_id set default 'classic';

create or replace function public.validate_reward_equipment() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.avatar_id is not null and new.avatar_id !~ '^avatar-([1-9]|1[0-2])$' and not exists (
    select from public.reward_catalog where kind='avatar' and id=new.avatar_id and games<=public.reward_total(new.id)
  ) then raise exception 'Avatar locked' using errcode='23514'; end if;
  if new.deck_id <> 'classic' and not exists (
    select from public.reward_catalog where kind='deck' and id=new.deck_id and games<=public.reward_total(new.id)
  ) then raise exception 'Deck locked' using errcode='23514'; end if;
  return new;
end $$;

update public.user_profiles set deck_id = 'classic'
where deck_id = 'impossible-hotel' and public.reward_total(id) < 1;

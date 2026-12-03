-- Run on a disposable database through the taunt_recording_budget migration.
\set ON_ERROR_STOP on
create temporary table migration_player as select gen_random_uuid() as id, gen_random_uuid() as token;
create temporary table exhausted_player as select gen_random_uuid() as id;
insert into auth.users (id) select id from migration_player;
insert into auth.users (id) select id from exhausted_player;
update public.user_stats set games_completed=15 where user_id=(select id from migration_player);

insert into public.user_taunts (user_id, outcome, slot, text, avatar_id, audio_path, generation_count)
  select id, 'given', 0, 'Sly original', 'avatar-13', id || '/original.wav', 3 from migration_player;
insert into public.user_taunts (user_id, outcome, slot, generation_count, generation_month)
  select id, 'denied', 1, 4, date '2000-01-01' from migration_player;
insert into public.user_taunts (user_id, outcome, slot, generation_count)
  select id, 'given', 1, 2 from migration_player;
insert into public.user_taunts (user_id, outcome, slot, generation_count)
  select id, outcome, slot, 4 from exhausted_player cross join (values ('given',0),('denied',0),('denied',1)) s(outcome,slot);
do $$
declare
  player migration_player%rowtype;
begin
  select * into strict player from migration_player;
  assert public.begin_taunt_save(player.id,'given',0,'Mango original','avatar-14',player.token)->>'status' = 'reserved';
end $$;

\ir ../supabase/migrations/20261203063841_avatar_taunt_recordings.sql

do $$
declare
  player migration_player%rowtype;
  result jsonb;
begin
  select * into strict player from migration_player;
  assert (select count(*)=1 from public.user_avatar_taunts where user_id=player.id), 'only a recorded line was copied';
  assert exists (select from public.user_avatar_taunts where user_id=player.id and avatar_id='avatar-13'
    and outcome='given' and slot=0 and text='Sly original' and audio_path=player.id||'/original.wav');
  assert exists (select from public.user_taunts where user_id=player.id and outcome='denied' and slot=1
    and generation_count=4 and generation_month=date '2000-01-01'), 'empty slots keep usage history';
  assert exists (select from public.user_taunts where user_id=player.id and outcome='given' and slot=0
    and pending_token=player.token and generation_count=3), 'the in-flight reservation survives';
  assert exists (select from public.user_taunt_monthly_usage where user_id=player.id and generation_count=5),
    'only current-month usage from every legacy slot counts';
  assert exists (select from public.user_taunt_monthly_usage where user_id=(select id from exhausted_player) and generation_count=12);
  assert public.begin_taunt_save((select id from exhausted_player),'given',-1,'One more','avatar-1',gen_random_uuid())->>'status'='quota',
    'an account that already spent twelve generations cannot spend again this month';
  assert exists (select from public.taunt_recording_budget where token=player.token and credits=60 and not settled);
  result := public.complete_taunt_save(player.id,'given',0,'Mango original','avatar-14',player.id||'/'||player.token||'.wav',player.token);
  assert result->>'status'='saved' and (result->>'remaining')::integer=4, 'the previous server can complete its lease';
  assert (select count(*)=2 from public.user_avatar_taunts where user_id=player.id), 'both recordings remain live';
  assert exists (select from public.user_taunts where user_id=player.id and outcome='given' and slot=0
    and avatar_id='avatar-14' and generation_count=4 and pending_token is null);
  assert not exists (select from public.retired_taunt_audio where user_id=player.id);
end $$;
delete from public.taunt_recording_budget where token=(select token from migration_player);
delete from auth.users where id=(select id from migration_player);
delete from auth.users where id=(select id from exhausted_player);

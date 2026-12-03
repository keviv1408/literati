\set ON_ERROR_STOP on
begin;
insert into auth.users (id) values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
do $$
declare
  who uuid := '11111111-1111-4111-8111-111111111111';
  token uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  other_token uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  result jsonb;
  i integer;
begin
  result := public.begin_taunt_save(who, 'given', 0, 'Nice try!', 'avatar-3', token);
  assert result->>'status' = 'reserved', 'first save reserves';
  assert (select generation_count = 0 from public.user_taunts where user_id=who and outcome='given' and slot=0), 'reservation does not charge quota';
  result := public.begin_taunt_save(who, 'given', 0, 'Other', 'avatar-3', other_token);
  assert result->>'status' = 'busy', 'parallel reservation rejected';
  result := public.complete_taunt_save(who, 'given', 0, 'Nice try!', 'avatar-3', who||'/'||other_token||'.wav', other_token);
  assert result->>'status' = 'stale', 'wrong lease cannot publish';
  result := public.complete_taunt_save(who, 'given', 0, 'Nice try!', 'avatar-3', who||'/'||token||'.wav', token);
  assert result->>'status' = 'saved', 'matching lease publishes';
  result := public.complete_taunt_save(who, 'given', 0, 'Nice try!', 'avatar-3', who||'/'||token||'.wav', token);
  assert result->>'status' = 'stale', 'completion charges once';
  result := public.begin_taunt_save(who, 'given', 0, 'Nice try!', 'avatar-3', token);
  assert result->>'status' = 'unchanged', 'same text and voice free';
  for i in 2..10 loop
    token := gen_random_uuid();
    result := public.begin_taunt_save(who, 'given', 0, 'Taunt '||i, 'avatar-3', token);
    assert result->>'status' = 'reserved', 'remaining allowance reserves';
    result := public.complete_taunt_save(who, 'given', 0, 'Taunt '||i, 'avatar-3', who||'/'||token||'.wav', token);
    assert result->>'status' = 'saved', 'remaining allowance publishes';
  end loop;
  result := public.begin_taunt_save(who, 'given', 0, 'Eleventh', 'avatar-3', token);
  assert result->>'status' = 'quota', 'eleventh recording refused';
  result := public.begin_taunt_save(who, 'given', 0, 'Taunt 10', 'avatar-4', token);
  assert result->>'status' = 'quota', 'voice changes count';
  result := public.begin_taunt_save(who, 'given', 0, '', 'avatar-3', token);
  assert result->>'status' = 'cleared', 'clear works at exhausted quota';
  assert (select retired_at=now() from public.retired_taunt_audio where audio_path=who||'/'||token||'.wav'), 'retirement starts at replacement, not original creation';
  result := public.begin_taunt_save(who, 'given', 0, 'After clearing', 'avatar-3', token);
  assert result->>'status' = 'quota', 'clear cannot reset allowance';
  assert public.begin_taunt_save(who,'denied',1,'Other avatar','avatar-4',gen_random_uuid())->>'status'='quota',
    'the ten successful recordings cover all avatars, slots and outcomes';
  update public.user_taunt_monthly_usage set generation_month=date '2000-01-01' where user_id=who;
  token := gen_random_uuid();
  result := public.begin_taunt_save(who, 'given', 1, 'Other slot', 'avatar-3', token);
  assert result->>'status' = 'reserved', 'another calendar month opens new capacity';
  assert public.cancel_taunt_save(who, 'given', 1, other_token) = false, 'cannot cancel another lease';
  assert public.cancel_taunt_save(who, 'given', 1, token) = true, 'failed generation releases lease';
  assert (select generation_count = 0 from public.user_taunts where user_id=who and outcome='given' and slot=1), 'failure does not charge';
  token := gen_random_uuid();
  result := public.begin_taunt_save(who, 'given', 0, repeat('猫',30), 'avatar-3', token);
  assert result->>'status' = 'reserved', 'month resets and 30 Unicode codepoints accepted';
  update public.user_taunts set pending_until=now()-interval '1 second' where user_id=who and outcome='given' and slot=0;
  result := public.complete_taunt_save(who, 'given', 0, 'Expired', 'avatar-3', who||'/'||token||'.wav', token);
  assert result->>'status' = 'stale', 'expired generation cannot publish';
  result := public.begin_taunt_save(who, 'given', 0, 'Recovered', 'avatar-3', other_token);
  assert result->>'status' = 'reserved', 'expired lease can be retried';
  begin
    perform public.begin_taunt_save(who, 'given', -2, 'No', 'avatar-3', token);
    raise exception 'invalid slot accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.begin_taunt_save(who, 'given', 0, repeat('猫',31), 'avatar-3', token);
    raise exception 'long text accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.begin_taunt_save(who, 'given', 0, E'line\nbreak', 'avatar-3', token);
    raise exception 'control characters accepted';
  exception when invalid_parameter_value then null; end;
  assert not has_function_privilege('anon', 'public.begin_taunt_save(uuid,text,integer,text,text,uuid)', 'execute'), 'anon cannot reserve';
  assert not has_function_privilege('authenticated', 'public.complete_taunt_save(uuid,text,integer,text,text,text,uuid)', 'execute'), 'browser cannot publish';
  assert not has_table_privilege('authenticated', 'public.user_taunts', 'update'), 'browser cannot alter quota';
  assert has_function_privilege('service_role', 'public.begin_taunt_save(uuid,text,integer,text,text,uuid)', 'execute'), 'backend can reserve';
  assert (select relrowsecurity from pg_class where oid='public.user_taunts'::regclass), 'RLS enabled';
end $$;
set local role service_role;
do $$
declare
  who uuid := '11111111-1111-4111-8111-111111111111';
  other uuid := '22222222-2222-4222-8222-222222222222';
  token uuid := gen_random_uuid();
  previous uuid := gen_random_uuid();
  result jsonb;
begin
  result := public.begin_taunt_save(other,'given',0,'Old','avatar-1',previous);
  assert result->>'status'='reserved';
  result := public.complete_taunt_save(other,'given',0,'Old','avatar-1',other||'/'||previous||'.wav',previous);
  assert result->>'status'='saved';
  delete from public.taunt_recording_budget;
  insert into public.taunt_recording_budget (token,reserved_at,credits) values
    (gen_random_uuid(), now() - interval '745 hours', 30000),
    (gen_random_uuid(), now() - interval '743 hours', 29940);
  result := public.begin_taunt_save(who, 'denied', 1, 'New!', 'avatar-1', token);
  assert result->>'budget_reserved'='true', 'the final hold fits after an older hold expires';
  assert (select sum(credits)=30000 from public.taunt_recording_budget), 'reserves 60 before synthesis';
  assert public.cancel_taunt_save(who,'denied',1,token), 'slot releases after failed generation';
  result := public.begin_taunt_save(other,'given',0,'Try!','avatar-1',gen_random_uuid());
  assert result->>'status'='site_quota', 'shared budget counts failures and crosses account boundaries';
  assert not exists(select from public.user_taunts where user_id=other and pending_token is not null), 'site limit does not hold a personal slot';
  assert (public.begin_taunt_save(other,'given',0,'Old','avatar-1',gen_random_uuid())->>'status')='unchanged', 'saving unchanged remains free';
  assert (public.begin_taunt_save(other,'given',0,'','avatar-1',gen_random_uuid())->>'status')='cleared', 'clearing remains free';
  perform public.settle_taunt_credits(token, 6);
  perform public.settle_taunt_credits(token, 0);
  assert (select credits=6 from public.taunt_recording_budget where settled), 'repeated settlement cannot refund twice';
  assert (select sum(credits)=29946 from public.taunt_recording_budget), 'only reported cost retained';
  delete from public.taunt_recording_budget where not settled;
  result := public.begin_taunt_save(who,'denied',1,'Retry','avatar-1',token);
  assert result->>'status'='busy', 'a completed budget token cannot authorize another request';
  assert (select sum(credits)=6 from public.taunt_recording_budget), 'duplicate token leaves cost unchanged';
  insert into public.taunt_recording_budget (token,reserved_at,credits) values (gen_random_uuid(), now(), 29934);
  token := gen_random_uuid();
  result := public.begin_taunt_save(other,'denied',0,'Hello','avatar-1',token);
  assert result->>'status'='reserved';
  perform public.settle_taunt_credits(token, 65);
  assert (select sum(credits)=30005 from public.taunt_recording_budget), 'a surcharge above the estimate counts in full';
  result := public.begin_taunt_save(who,'denied',1,'Try','avatar-1',gen_random_uuid());
  assert result->>'status'='site_quota', 'surcharge stops new recordings';
  assert not has_function_privilege('authenticated', 'public.settle_taunt_credits(uuid,bigint)', 'execute'), 'browser cannot alter cost';
  assert not has_table_privilege('anon', 'public.taunt_recording_budget', 'select'), 'budget is private';
  assert has_function_privilege('service_role', 'public.settle_taunt_credits(uuid,bigint)', 'execute'), 'server can settle';
  delete from public.user_taunts where user_id=other or outcome='denied';
end $$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
do $$ begin
  assert (select count(*)=0 from public.user_taunts), 'owners cannot read another user quota';
end $$;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
do $$ begin
  assert (select count(*)=2 from public.user_taunts), 'owner can read own rows';
end $$;
reset role;
rollback;

begin;
insert into auth.users(id) values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
update public.user_stats set games_completed=15 where user_id='11111111-1111-4111-8111-111111111111';
set local role service_role;
do $$
declare
  who uuid := '11111111-1111-4111-8111-111111111111';
  sly uuid := gen_random_uuid();
  mango uuid := gen_random_uuid();
  replacement uuid := gen_random_uuid();
  result jsonb;
begin
  result := public.begin_taunt_save(who,'given',0,'Got it','avatar-13',sly);
  assert result->>'status'='reserved';
  assert public.begin_taunt_save(who,'given',0,'Mine','avatar-14',mango)->>'status'='busy', 'avatars share the lease';
  assert public.complete_taunt_save(who,'given',0,'Got it','avatar-14',who||'/'||sly||'.wav',sly)->>'status'='stale',
    'a reservation cannot publish another avatar';
  assert public.complete_taunt_save(who,'given',0,'Got it','avatar-13',who||'/'||sly||'.wav',sly)->>'status'='saved';
  result := public.begin_taunt_save(who,'given',0,'Mine','avatar-14',mango);
  assert result->>'status'='reserved' and result->>'previous_path' is null, 'a new avatar starts with an empty slot';
  assert public.complete_taunt_save(who,'given',0,'Mine','avatar-14',who||'/'||mango||'.wav',mango)->>'status'='saved';
  assert not public.cancel_taunt_save(who,'given',0,mango), 'a timed-out response cannot authorize deleting published audio';
  assert not exists (select from public.retired_taunt_audio where user_id=who), 'a different avatar keeps its audio';

  result := public.begin_taunt_save(who,'given',0,'Got it','avatar-13',gen_random_uuid());
  assert result->>'status'='unchanged' and result->>'previous_path'=who||'/'||sly||'.wav';
  assert exists (select from public.user_taunts where user_id=who and outcome='given' and slot=0
    and avatar_id='avatar-13' and text='Got it' and audio_path=who||'/'||sly||'.wav' and generation_count=2),
    'the previous server reads the requested avatar after an unchanged save';
  assert (select count(*)=2 from public.taunt_recording_budget), 'switching back to an unchanged line reserves no credits';
  result := public.begin_taunt_save(who,'given',0,'New Sly','avatar-13',replacement);
  assert result->>'status'='reserved' and result->>'previous_path'=who||'/'||sly||'.wav';
  assert public.complete_taunt_save(who,'given',0,'New Sly','avatar-13',who||'/'||replacement||'.wav',replacement)->>'status'='saved';
  assert (select array_agg(audio_path)=array[who||'/'||sly||'.wav'] from public.retired_taunt_audio where user_id=who),
    'only the replaced recording was retired';
  assert exists (select from public.user_avatar_taunts where user_id=who and avatar_id='avatar-14'
    and text='Mine' and audio_path=who||'/'||mango||'.wav');
  result := public.begin_taunt_save(who,'given',0,'','avatar-14',gen_random_uuid());
  assert result->>'status'='cleared' and result->>'previous_path'=who||'/'||mango||'.wav';
  assert not exists (select from public.user_avatar_taunts where user_id=who and avatar_id='avatar-14');
  assert exists (select from public.retired_taunt_audio where audio_path=who||'/'||mango||'.wav');
  assert not exists (select from public.retired_taunt_audio where audio_path=who||'/'||replacement||'.wav');
  assert exists (select from public.user_taunts where user_id=who and outcome='given' and slot=0
    and avatar_id is null and text='' and audio_path is null and generation_count=3),
    'the previous server reads an empty slot without refunding a recording';
  assert exists (select from public.user_avatar_taunts where user_id=who and outcome='given' and slot=0
    and avatar_id='avatar-13' and text='New Sly' and audio_path=who||'/'||replacement||'.wav'),
    'clearing Mango preserves the Sly recording';
  result := public.begin_taunt_save(who,'given',0,'','avatar-14',gen_random_uuid());
  assert result->>'status'='cleared' and result->>'previous_path' is null, 'repeated clear is free';
  mango := gen_random_uuid();
  assert public.begin_taunt_save(who,'given',0,'New Mango','avatar-14',mango)->>'status'='reserved';
  assert public.complete_taunt_save(who,'given',0,'New Mango','avatar-14',who||'/'||mango||'.wav',mango)->>'status'='saved';
  assert (select generation_count=4 from public.user_taunt_monthly_usage where user_id=who);
  assert public.begin_taunt_save(who,'given',-1,'New Sly','avatar-13',gen_random_uuid())->>'status'='unchanged',
    'appending the same line reuses its recording for this avatar';
  assert not has_table_privilege('anon', 'public.user_taunt_monthly_usage','select');
  assert not has_table_privilege('authenticated','public.user_taunt_monthly_usage','insert,update,delete');
  assert not has_table_privilege('anon', 'public.user_avatar_taunts','select');
  assert not has_table_privilege('authenticated','public.user_avatar_taunts','insert,update,delete');
end $$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
do $$ begin
  assert (select count(*)=0 from public.user_avatar_taunts), 'other accounts cannot read avatar lines';
  assert (select count(*)=0 from public.user_taunt_monthly_usage), 'other accounts cannot read monthly usage';
end $$;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
do $$ begin
  assert (select count(*)=2 from public.user_avatar_taunts), 'an owner can see both avatars in one slot';
  assert (select count(*)=1 from public.user_taunt_monthly_usage), 'owner can see the shared generation count';
end $$;
rollback;

begin;
do $$
declare
  who uuid := gen_random_uuid();
  token uuid;
  allocated integer;
  first_slot integer;
  result jsonb;
  attempt integer;
begin
  insert into auth.users (id) values (who);
  update public.user_stats set games_completed=15 where user_id=who;
  for attempt in 1..10 loop
    token := gen_random_uuid();
    result := public.begin_taunt_save(who,'given',-1,'Sly '||attempt,'avatar-13',token);
    assert result->>'status'='reserved' and (result->>'budget_reserved')::boolean;
    allocated := (result->>'slot')::integer;
    if attempt=1 then
      first_slot := allocated;
      assert public.begin_taunt_save(who,'given',-1,'Sly 1','avatar-13',gen_random_uuid())->>'status'='busy',
        'concurrent retries of the same line cannot create duplicate recordings';
    end if;
    result := public.complete_taunt_save(who,'given',allocated,'Sly '||attempt,'avatar-13',who||'/'||token||'.wav',token);
    assert result->>'status'='saved' and (result->>'remaining')::integer=10-attempt;
  end loop;
  assert (select count(*)=10 from public.user_avatar_taunts where user_id=who and avatar_id='avatar-13' and outcome='given');
  result := public.begin_taunt_save(who,'given',-1,'Sly 1','avatar-13',gen_random_uuid());
  assert result->>'status'='unchanged' and (result->>'slot')::integer=first_slot and (result->>'remaining')::integer=0;
  assert (result->>'generation_month')::date = date_trunc('month', timezone('UTC', now()))::date;
  assert public.begin_taunt_save(who,'denied',-1,'Sly 1','avatar-13',gen_random_uuid())->>'status'='quota';
  assert public.begin_taunt_save(who,'given',-1,'Sly 1','avatar-14',gen_random_uuid())->>'status'='quota';
  assert (select count(*)=10 from public.taunt_recording_budget), 'a lost response cannot spend provider credits again';
  assert public.begin_taunt_save(who,'given',1000000,'Bogus slot','avatar-13',gen_random_uuid())->>'status'='missing';
  assert not exists (select from public.user_taunts where user_id=who and slot=1000000);
  update public.user_taunt_monthly_usage set generation_month=date '2000-01-01' where user_id=who;
  token := gen_random_uuid();
  result := public.begin_taunt_save(who,'given',-1,'Next month','avatar-13',token);
  allocated := (result->>'slot')::integer;
  result := public.complete_taunt_save(who,'given',allocated,'Next month','avatar-13',who||'/'||token||'.wav',token);
  assert result->>'status'='saved' and (result->>'remaining')::integer=9;
  assert (select count(*)=11 from public.user_avatar_taunts where user_id=who), 'recordings accumulate across months';
  assert (select generation_count=1 from public.user_taunt_monthly_usage where user_id=who);
  result := public.begin_taunt_save(who,'given',allocated,'','avatar-13',gen_random_uuid());
  assert result->>'status'='cleared' and (result->>'remaining')::integer=9;
  assert (result->>'generation_month')::date = date_trunc('month', timezone('UTC', now()))::date;
end $$;
rollback;

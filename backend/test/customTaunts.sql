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
  for i in 2..4 loop
    result := public.begin_taunt_save(who, 'given', 0, 'Taunt '||i, 'avatar-3', token);
    assert result->>'status' = 'reserved', 'remaining allowance reserves';
    result := public.complete_taunt_save(who, 'given', 0, 'Taunt '||i, 'avatar-3', who||'/'||token||'.wav', token);
    assert result->>'status' = 'saved', 'remaining allowance publishes';
  end loop;
  result := public.begin_taunt_save(who, 'given', 0, 'Fifth', 'avatar-3', token);
  assert result->>'status' = 'quota', 'fifth recording refused';
  result := public.begin_taunt_save(who, 'given', 0, 'Taunt 4', 'avatar-4', token);
  assert result->>'status' = 'quota', 'voice changes count';
  result := public.begin_taunt_save(who, 'given', 0, '', 'avatar-3', token);
  assert result->>'status' = 'cleared', 'clear works at exhausted quota';
  assert (select retired_at=now() from public.retired_taunt_audio where audio_path=who||'/'||token||'.wav'), 'retirement starts at replacement, not original creation';
  result := public.begin_taunt_save(who, 'given', 0, 'After clearing', 'avatar-3', token);
  assert result->>'status' = 'quota', 'clear cannot reset allowance';
  result := public.begin_taunt_save(who, 'given', 1, 'Other slot', 'avatar-3', token);
  assert result->>'status' = 'reserved', 'each slot independent';
  assert public.cancel_taunt_save(who, 'given', 1, other_token) = false, 'cannot cancel another lease';
  assert public.cancel_taunt_save(who, 'given', 1, token) = true, 'failed generation releases lease';
  assert (select generation_count = 0 from public.user_taunts where user_id=who and outcome='given' and slot=1), 'failure does not charge';
  update public.user_taunts set generation_month = date '2000-01-01' where user_id=who and outcome='given' and slot=0;
  result := public.begin_taunt_save(who, 'given', 0, repeat('猫',30), 'avatar-3', token);
  assert result->>'status' = 'reserved', 'month resets and 30 Unicode codepoints accepted';
  update public.user_taunts set pending_until=now()-interval '1 second' where user_id=who and outcome='given' and slot=0;
  result := public.complete_taunt_save(who, 'given', 0, 'Expired', 'avatar-3', who||'/'||token||'.wav', token);
  assert result->>'status' = 'stale', 'expired generation cannot publish';
  result := public.begin_taunt_save(who, 'given', 0, 'Recovered', 'avatar-3', other_token);
  assert result->>'status' = 'reserved', 'expired lease can be retried';
  begin
    perform public.begin_taunt_save(who, 'given', 2, 'No', 'avatar-3', token);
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

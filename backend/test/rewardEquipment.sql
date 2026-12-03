begin;
do $$
declare
  owner uuid := gen_random_uuid();
begin
  insert into auth.users(id,raw_user_meta_data) values(owner,'{"avatar_id":"avatar-13"}');
  assert (select avatar_id = 'avatar-1' and deck_id = 'classic' from public.user_profiles where id=owner);
  assert not ((public.reward_progress(owner)->'owned') ? 'impossible-hotel');
  begin
    update public.user_profiles set deck_id='impossible-hotel' where id=owner;
    assert false, 'Impossible Hotel equipped before the first game';
  exception when check_violation then null;
  end;
  update public.user_stats set games_completed=1 where user_id=owner;
  assert (public.reward_progress(owner)->'unseen') ? 'impossible-hotel';
  update public.user_profiles set deck_id='impossible-hotel' where id=owner;
  update public.user_profiles set deck_id='classic' where id=owner;
  update public.user_stats set games_completed=2 where user_id=owner;
  begin
    update public.user_profiles set deck_id='last-train-home' where id=owner;
    assert false;
  exception when check_violation then null;
  end;
  update public.user_stats set games_completed=3 where user_id=owner;
  update public.user_profiles set deck_id='last-train-home' where id=owner;
  update public.user_stats set games_completed=4 where user_id=owner;
  begin
    update public.user_profiles set avatar_id='avatar-13' where id=owner;
    assert false;
  exception when check_violation then null;
  end;
  update public.user_stats set games_completed=5 where user_id=owner;
  update public.user_profiles set avatar_id='avatar-13' where id=owner;
  assert (select deck_id='last-train-home' and avatar_id='avatar-13' from public.user_profiles where id=owner);
  assert (select count(*)=3 from public.consume_reward_reveals(owner));
  assert (select count(*)=0 from public.consume_reward_reveals(owner));
  update public.user_stats set games_completed=9 where user_id=owner;
  begin
    update public.user_profiles set deck_id='monsoon-matchbox' where id=owner;
    assert false;
  exception when check_violation then null;
  end;
  update public.user_stats set games_completed=10 where user_id=owner;
  update public.user_profiles set deck_id='monsoon-matchbox' where id=owner;
  assert (select array_agg(id) = array['monsoon-matchbox'] from public.consume_reward_reveals(owner) id);
  assert (select avatar_id='avatar-13' from public.user_profiles where id=owner);
  update public.user_stats set games_completed=14 where user_id=owner;
  assert not public.can_use_taunt_avatar(owner,'avatar-14');
  begin
    update public.user_profiles set avatar_id='avatar-14' where id=owner;
    assert false;
  exception when check_violation then null;
  end;
  update public.user_stats set games_completed=15 where user_id=owner;
  update public.user_profiles set avatar_id='avatar-14' where id=owner;
  assert (select deck_id='monsoon-matchbox' and avatar_id='avatar-14' from public.user_profiles where id=owner);
  assert public.can_use_taunt_avatar(owner,'avatar-14');
  assert (select array_agg(id) = array['avatar-14'] from public.consume_reward_reveals(owner) id);
  assert (select count(*)=0 from public.consume_reward_reveals(owner));
end $$;
do $$
declare
  owner uuid := gen_random_uuid();
  reward record;
  token uuid;
begin
  insert into auth.users(id) values(owner);
  for reward in select * from public.reward_catalog where games >= 25 order by games loop
    update public.user_stats set games_completed=reward.games-1 where user_id=owner;
    assert not ((public.reward_progress(owner)->'owned') ? reward.id);
    begin
      if reward.kind='deck' then
        update public.user_profiles set deck_id=reward.id where id=owner;
      else
        assert not public.can_use_taunt_avatar(owner,reward.id);
        update public.user_profiles set avatar_id=reward.id where id=owner;
      end if;
      assert false;
    exception when check_violation then null;
    end;
    update public.user_stats set games_completed=reward.games where user_id=owner;
    assert (public.reward_progress(owner)->'owned') ? reward.id;
    if reward.kind='deck' then
      update public.user_profiles set deck_id=reward.id where id=owner;
    else
      update public.user_profiles set avatar_id=reward.id where id=owner;
      token := gen_random_uuid();
      assert public.begin_taunt_save(owner,'given',0,reward.id,reward.id,token)->>'status' = 'reserved';
      assert public.complete_taunt_save(owner,'given',0,reward.id,reward.id,owner::text||'/'||token::text||'.wav',token)->>'status' = 'saved';
    end if;
  end loop;
  assert (select array_agg(id) from public.consume_reward_reveals(owner) id) =
    array['impossible-hotel','last-train-home','avatar-13','monsoon-matchbox','avatar-14','museum-of-small-disasters','saturday-morning','avatar-15','one-square-of-garden','avatar-16'];
  assert (select count(*)=0 from public.consume_reward_reveals(owner));
end $$;
do $$ begin
  assert not has_column_privilege('authenticated', 'public.user_profiles', 'deck_id', 'select');
  assert not has_column_privilege('anon', 'public.user_profiles', 'deck_id', 'select');
  assert has_column_privilege('authenticated', 'public.user_profiles', 'avatar_id', 'select');
end $$;
rollback;

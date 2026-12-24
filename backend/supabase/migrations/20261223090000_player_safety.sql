begin;
-- While this waits for a lock, the site waits behind it. It stops instead, changes nothing and can be run again.
set local lock_timeout = '5s';

-- A sign-up locks auth.users before user_profiles. The other order could deadlock with one.
lock table auth.users in share row exclusive mode;

alter table public.user_profiles
  add column age_group text check (age_group in ('under_13', '13_to_17', 'adult')),
  add column rules_version integer,
  add column rules_agreed_at timestamptz,
  add column age_answered_at timestamptz;

-- Guests have no row in auth.users, so a player ID is a foreign key only where the player must have an account.
create table public.player_blocks (
  blocker_id uuid not null,
  blocked_id uuid not null,
  blocker_is_guest boolean not null,
  known_name text not null,
  created_at timestamptz not null default now(),
  -- The accounts a merge already copied this block to, so that the next merge does not undo an unblock.
  copied_to uuid[] not null default '{}',
  -- A merge gave this guest's block to an account. The guest keeps it, and the next merge does not undo an unblock there.
  merged boolean not null default false,
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index player_blocks_blocked_id on public.player_blocks (blocked_id);

create table public.player_restrictions (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null,
  kind text not null check (kind in ('voice', 'lines', 'suspended', 'name')),
  name_key text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid not null,
  lifted_at timestamptz,
  lifted_by uuid,
  check ((kind = 'name') = (name_key is not null))
);
create index player_restrictions_player_id on public.player_restrictions (player_id);

create table public.removed_lines (
  line_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  text_key text not null,
  audio_path text not null,
  removed_at timestamptz not null default now(),
  removed_by uuid not null,
  -- Where the line was, until its owner dismisses the notice there.
  avatar_id text,
  outcome text,
  slot integer,
  check (num_nulls(avatar_id, outcome, slot) in (0, 3))
);
create index removed_lines_user_id on public.removed_lines (user_id);

-- Clean-up deletes rooms sooner than the evidence, so nothing below references rooms.
create table public.room_players (
  room_id uuid not null,
  room_code text not null,
  player_id uuid not null,
  is_guest boolean not null,
  display_name text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (room_id, player_id, display_name)
);
create index room_players_player_id on public.room_players (player_id, last_seen_at);

create table public.room_voice_sessions (
  session_id uuid primary key,
  room_id uuid not null,
  player_id uuid not null,
  joined_at timestamptz not null,
  left_at timestamptz
);

create table public.room_lines (
  room_id uuid not null,
  generation uuid not null,
  player_id uuid not null,
  line_id uuid not null,
  avatar_id text not null,
  outcome text not null check (outcome in ('given', 'denied')),
  text text not null,
  recorded_at timestamptz not null default now(),
  primary key (room_id, generation, player_id, line_id)
);

create table public.player_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid,
  reporter_is_guest boolean not null,
  reported_id uuid not null,
  reported_is_guest boolean not null,
  kind text not null check (kind in ('name', 'line', 'voice', 'other')),
  reason text not null check (reason in ('harassment', 'hate', 'threats', 'sexual', 'personal_info', 'other')),
  note text check (char_length(note) <= 500),
  room_id uuid,
  room_code text,
  subject_key text not null,
  evidence jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'actioned', 'dismissed')),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by uuid,
  check ((status = 'open') = (closed_at is null))
);
create unique index player_reports_open_subject on public.player_reports (reporter_id, reported_id, kind, subject_key)
  where status = 'open';

create table public.moderators (
  user_id uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default now()
);

create table public.moderator_log (
  id uuid primary key default gen_random_uuid(),
  moderator_id uuid not null,
  action text not null,
  player_id uuid not null,
  report_ids uuid[] not null default '{}',
  detail jsonb not null default '{}',
  note text not null check (btrim(note) <> '' and char_length(note) <= 500),
  created_at timestamptz not null default now()
);

create table public.report_alerts (
  only_row boolean primary key default true check (only_row),
  last_attempt_at timestamptz,
  last_sent_at timestamptz,
  last_error text
);
insert into public.report_alerts default values;

alter table public.player_blocks enable row level security;
alter table public.player_restrictions enable row level security;
alter table public.removed_lines enable row level security;
alter table public.room_players enable row level security;
alter table public.room_voice_sessions enable row level security;
alter table public.room_lines enable row level security;
alter table public.player_reports enable row level security;
alter table public.moderators enable row level security;
alter table public.moderator_log enable row level security;
alter table public.report_alerts enable row level security;
revoke all on public.player_blocks, public.player_restrictions, public.removed_lines, public.room_players,
  public.room_voice_sessions, public.room_lines, public.player_reports, public.moderators, public.moderator_log,
  public.report_alerts from public, anon, authenticated;
grant select, insert, update, delete on public.player_blocks, public.player_restrictions, public.removed_lines,
  public.room_players, public.room_voice_sessions, public.room_lines, public.player_reports, public.moderators,
  public.moderator_log, public.report_alerts to service_role;

create function public.player_safety(p_player_ids uuid[]) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_object_agg(wanted.id, jsonb_build_object(
    'ageGroup', profile.age_group,
    'rulesVersion', profile.rules_version,
    'answeredAt', profile.age_answered_at,
    -- The longest one comes last, so it wins when a reader keeps one per kind.
    'restrictions', (
      select coalesce(jsonb_agg(jsonb_build_object('id', held.id, 'kind', held.kind, 'expiresAt', held.expires_at)
        order by held.expires_at nulls last, held.created_at, held.id), '[]')
      from public.player_restrictions as held
      where held.player_id = wanted.id and held.kind <> 'name'
        and held.lifted_at is null and coalesce(held.expires_at, 'infinity') > now()),
    'removedNames', (
      select coalesce(jsonb_agg(distinct held.name_key), '[]')
      from public.player_restrictions as held
      where held.player_id = wanted.id and held.kind = 'name'
        and held.lifted_at is null and coalesce(held.expires_at, 'infinity') > now()),
    'removedLines', (
      select coalesce(jsonb_agg(jsonb_build_object('lineId', line.line_id, 'textKey', line.text_key)
        order by line.removed_at, line.line_id), '[]')
      from public.removed_lines as line where line.user_id = wanted.id),
    'blocked', (
      select coalesce(jsonb_agg(block.blocked_id order by block.created_at, block.blocked_id), '[]')
      from public.player_blocks as block where block.blocker_id = wanted.id)
  )), '{}')
  from (select distinct id from unnest(p_player_ids) as id where id is not null) as wanted
  left join public.user_profiles as profile on profile.id = wanted.id
$$;

create function public.save_safety_answer(p_user_id uuid, p_age_group text, p_rules_version integer) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  saved public.user_profiles%rowtype;
begin
  if p_age_group is null or p_age_group not in ('under_13', '13_to_17', 'adult')
    or p_rules_version is null or p_rules_version < 1 then
    raise exception 'Invalid safety answer' using errcode = '22023';
  end if;
  select * into strict saved from public.user_profiles where id = p_user_id for update;

  if saved.age_group is null
    or (saved.age_group = '13_to_17' and saved.age_answered_at < now() - interval '365 days') then
    update public.user_profiles set age_group = p_age_group, age_answered_at = now(),
      rules_version = greatest(rules_version, p_rules_version), rules_agreed_at = now()
      where id = p_user_id returning * into saved;
  elsif saved.age_group <> 'under_13' and p_rules_version > coalesce(saved.rules_version, 0) then
    update public.user_profiles set rules_version = p_rules_version, rules_agreed_at = now()
      where id = p_user_id returning * into saved;
  end if;
  return jsonb_build_object('ageGroup', saved.age_group, 'rulesVersion', saved.rules_version,
    'answeredAt', saved.age_answered_at);
end $$;

create function public.merge_guest_safety(p_guest_id uuid, p_account_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if p_guest_id is null or p_account_id is null or p_guest_id = p_account_id then
    raise exception 'A merge needs a guest and an account' using errcode = '22023';
  end if;
  -- One merge at a time, because two at once would miss each other's blocks and copies.
  perform pg_advisory_xact_lock(hashtextextended('merge_guest_safety', 0));
  -- The account can be deleted by now. This only reads, because a deletion holds the row while it waits for the lock.
  if not exists (select from public.user_profiles where id = p_account_id) then return; end if;

  with given as (
    update public.player_blocks set merged = true where blocker_id = p_guest_id and not merged
      returning blocked_id, known_name, created_at, copied_to
  )
  insert into public.player_blocks as own (blocker_id, blocked_id, blocker_is_guest, known_name, created_at, copied_to)
    select p_account_id, blocked_id, false, known_name, created_at, copied_to from given where blocked_id <> p_account_id
    on conflict (blocker_id, blocked_id) do update set copied_to = own.copied_to || excluded.copied_to;

  with marked as (
    update public.player_blocks set copied_to = copied_to || p_account_id
      where blocked_id = p_guest_id and blocker_id <> p_account_id and p_account_id <> all(copied_to)
      returning blocker_id, blocker_is_guest, known_name, created_at, merged
  )
  insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name, created_at, merged)
    select blocker_id, p_account_id, blocker_is_guest, known_name, created_at, merged from marked
    on conflict do nothing;

  -- A copy is known by its origin, so one that was lifted is not added again.
  insert into public.player_restrictions (player_id, kind, name_key, expires_at, created_at, created_by)
    select p_account_id, held.kind, held.name_key, held.expires_at, held.created_at, held.created_by
    from public.player_restrictions as held
    where held.player_id = p_guest_id and held.lifted_at is null and coalesce(held.expires_at, 'infinity') > now()
      and not exists (select from public.player_restrictions as own where own.player_id = p_account_id
        and (own.kind, own.name_key, own.created_at, own.created_by)
          is not distinct from (held.kind, held.name_key, held.created_at, held.created_by));
end $$;

create function public.record_room_players(p_room_id uuid, p_room_code text, p_players jsonb) returns void
language sql security invoker set search_path = '' as $$
  insert into public.room_players (room_id, room_code, player_id, is_guest, display_name)
    select distinct on (person.id, player."displayName") p_room_id, p_room_code, person.id, player."isGuest", player."displayName"
    from jsonb_to_recordset(p_players) as player("playerId" text, "isGuest" boolean, "displayName" text)
    cross join lateral (
      select substring(player."playerId" from '(?i)^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')::uuid as id
    ) as person
    -- A bot's ID is not a UUID.
    where person.id is not null
    order by person.id, player."displayName"
    on conflict (room_id, player_id, display_name) do update set last_seen_at = now()
$$;

create or replace function public.capture_game_taunts(p_room_id uuid, p_generation uuid, p_recordings jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  captured jsonb;
begin
  -- Only competing captures and room deletion need to wait for this snapshot.
  perform pg_advisory_xact_lock(hashtextextended('game_taunts:' || p_room_id::text, 0));
  if not exists (select from public.rooms where id = p_room_id and game_generation = p_generation and status = 'in_progress') then
    return null;
  end if;

  select recordings into captured from public.game_taunt_snapshots
   where room_id = p_room_id and generation = p_generation;
  if found then return captured; end if;

  insert into public.game_taunt_snapshots (room_id, generation, recordings)
    values (p_room_id, p_generation, p_recordings)
    on conflict (room_id) do update set generation = excluded.generation, recordings = excluded.recordings;

  insert into public.room_lines (room_id, generation, player_id, line_id, avatar_id, outcome, text)
    select p_room_id, p_generation, ids.player_id, ids.line_id, line->>'avatarId', reply.outcome, line->>'text'
    from jsonb_array_elements(p_recordings) as seat
    cross join unnest(array['given', 'denied']) as reply(outcome)
    cross join lateral jsonb_array_elements(case jsonb_typeof(seat->'customTaunts'->reply.outcome)
      when 'array' then seat->'customTaunts'->reply.outcome else '[]' end) as line
    cross join lateral (select
      substring(seat->>'playerId' from '(?i)^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')::uuid as player_id,
      substring(line->>'audioUrl' from '(?i)/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.wav$')::uuid as line_id
    ) as ids
    -- An entry that cannot be recorded must not stop the game from starting.
    where ids.player_id is not null and ids.line_id is not null and line->>'avatarId' is not null and line->>'text' is not null
    on conflict do nothing;
  return p_recordings;
end $$;

create function public.submit_player_report(p_report jsonb) returns text
language plpgsql security invoker set search_path = '' as $$
begin
  -- The unique index treats every missing reporter as a different one.
  if p_report->>'reporterId' is null then
    raise exception 'A report needs a reporter' using errcode = '22023';
  end if;
  -- A claim that runs now waits and counts this report, or came first and is older. now() can be before that claim.
  perform from public.report_alerts for share;
  insert into public.player_reports (reporter_id, reporter_is_guest, reported_id, reported_is_guest, kind, reason, note,
      room_id, room_code, subject_key, evidence, created_at)
    select report."reporterId", report."reporterIsGuest", report."reportedId", report."reportedIsGuest", report.kind,
      report.reason, report.note, report."roomId", report."roomCode", report."subjectKey", coalesce(report.evidence, '{}'),
      clock_timestamp()
    from jsonb_to_record(p_report) as report("reporterId" uuid, "reporterIsGuest" boolean, "reportedId" uuid,
      "reportedIsGuest" boolean, kind text, reason text, note text, "roomId" uuid, "roomCode" text, "subjectKey" text,
      evidence jsonb)
    on conflict (reporter_id, reported_id, kind, subject_key) where status = 'open' do nothing;
  return case when found then 'created' else 'duplicate' end;
end $$;

create function public.apply_moderation(p_moderator uuid, p_player uuid, p_action text, p_note text, p_options jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  options record;
  reports uuid[];
  closed integer;
  clip text;
  log_id uuid;
begin
  if not exists (select from public.moderators where user_id = p_moderator) then
    raise exception 'Not a moderator' using errcode = '42501';
  end if;

  select * into options from jsonb_to_record(coalesce(p_options, '{}')) as given("reportIds" uuid[],
    "expiresAt" timestamptz, "nameKey" text, "defaultName" text, "lineId" uuid, "textKey" text, "restrictionId" uuid);
  reports := array(select distinct unnest(options."reportIds"));
  if not (case
    when p_action = 'remove_name' then options."nameKey" is not null
    when p_action = 'remove_line' then options."lineId" is not null and options."textKey" is not null
    when p_action in ('voice_off', 'lines_off', 'suspend') then coalesce(options."expiresAt", 'infinity') > now()
    when p_action = 'lift' then options."restrictionId" is not null
    when p_action = 'dismiss' then cardinality(reports) > 0
    when p_action = 'clear_age' then true
    else false
  end) then
    raise exception 'Invalid action or options' using errcode = '22023';
  end if;

  update public.player_reports set status = case p_action when 'dismiss' then 'dismissed' else 'actioned' end,
    closed_at = now(), closed_by = p_moderator
    where id = any(reports) and reported_id = p_player and status = 'open';
  get diagnostics closed = row_count;
  if closed < cardinality(reports) then
    raise exception 'A report is no longer open' using errcode = 'P0002';
  end if;

  if p_action = 'remove_name' then
    insert into public.player_restrictions (player_id, kind, name_key, created_by)
      values (p_player, 'name', options."nameKey", p_moderator);
    update public.user_profiles set display_name = options."defaultName" where id = p_player;
    -- confirm_profile_nickname clears the suggestion in the update that changes the name.
    update public.user_profiles set nickname_suggestion = options."defaultName" where id = p_player;
  elsif p_action = 'remove_line' then
    -- Saving a line takes this lock first too, so the two cannot deadlock or cross.
    perform from public.user_taunt_monthly_usage where user_id = p_player for update;
    if not found then
      raise exception 'This player has no lines' using errcode = '22023';
    end if;
    clip := p_player || '/' || options."lineId" || '.wav';
    insert into public.removed_lines (line_id, user_id, text_key, audio_path, removed_by, avatar_id, outcome, slot)
      select options."lineId", p_player, options."textKey", clip, p_moderator, line.avatar_id, line.outcome, line.slot
      from (values (clip)) as removed(audio_path)
      left join public.user_avatar_taunts as line on line.user_id = p_player and line.audio_path = removed.audio_path
      on conflict do nothing;
    if not exists (select from public.removed_lines where line_id = options."lineId" and user_id = p_player) then
      raise exception 'This line belongs to another player' using errcode = '22023';
    end if;
    delete from public.user_avatar_taunts where user_id = p_player and audio_path = clip;
    update public.user_taunts set text = '', avatar_id = null, audio_path = null where user_id = p_player and audio_path = clip;
    delete from public.retired_taunt_audio where audio_path = clip;
    update public.game_taunt_snapshots as snapshot set recordings = (
      select jsonb_agg(case when seat.value->>'playerId' = p_player::text then jsonb_set(seat.value, '{customTaunts}', (
          select jsonb_object_agg(reply.key, (
            select coalesce(jsonb_agg(line.value order by line.place), '[]')
            from jsonb_array_elements(reply.value) with ordinality as line(value, place)
            where coalesce(line.value->>'audioUrl', '') not like '%/' || clip))
          from jsonb_each(seat.value->'customTaunts') as reply))
        else seat.value end order by seat.place)
      from jsonb_array_elements(snapshot.recordings) with ordinality as seat(value, place))
      where snapshot.recordings::text like '%/' || clip || '%';
  elsif p_action in ('voice_off', 'lines_off', 'suspend') then
    insert into public.player_restrictions (player_id, kind, expires_at, created_by)
      values (p_player, case p_action when 'voice_off' then 'voice' when 'lines_off' then 'lines' else 'suspended' end,
        options."expiresAt", p_moderator);
  elsif p_action = 'lift' then
    update public.player_restrictions set lifted_at = now(), lifted_by = p_moderator
      where id = options."restrictionId" and player_id = p_player
        and lifted_at is null and coalesce(expires_at, 'infinity') > now();
    if not found then
      raise exception 'This restriction is not active' using errcode = '22023';
    end if;
  elsif p_action = 'clear_age' then
    update public.user_profiles set age_group = null, rules_version = null, rules_agreed_at = null, age_answered_at = null
      where id = p_player;
    if not found then
      raise exception 'Only an account has a saved answer' using errcode = '22023';
    end if;
  end if;

  -- The live steps that follow read the clip from here when they are tried again.
  insert into public.moderator_log (moderator_id, action, player_id, report_ids, detail, note)
    values (p_moderator, p_action, p_player, reports, coalesce(p_options, '{}') - 'reportIds'
      || case when clip is null then '{}' else jsonb_build_object('audioPath', clip) end, p_note)
    returning id into log_id;
  return jsonb_build_object('logId', log_id, 'audioPath', clip);
end $$;

create function public.claim_report_alert() returns integer
language plpgsql security invoker set search_path = '' as $$
begin
  update public.report_alerts set last_attempt_at = now()
    where coalesce(last_attempt_at, '-infinity') <= now() - interval '15 minutes'
      and exists (select from public.player_reports
        where status = 'open' and created_at > coalesce(last_sent_at, '-infinity'));
  if not found then return 0; end if;
  return (select count(*) from public.player_reports where status = 'open');
end $$;

create function public.finish_report_alert(p_error text) returns void
language sql security invoker set search_path = '' as $$
  -- A report that arrived while the email was on its way is newer than the attempt, so it is announced next.
  update public.report_alerts set last_error = p_error,
    last_sent_at = case when p_error is null then last_attempt_at else last_sent_at end
    where only_row
$$;

create function public.purge_player_safety() returns void
language sql security invoker set search_path = '' as $$
  delete from public.room_players where last_seen_at < now() - interval '30 days';
  delete from public.room_voice_sessions where coalesce(left_at, joined_at) < now() - interval '30 days';
  delete from public.room_lines where recorded_at < now() - interval '30 days';
  delete from public.player_reports where closed_at < now() - interval '90 days';
  delete from public.player_restrictions where least(lifted_at, expires_at) < now() - interval '1 year';
  delete from public.moderator_log where created_at < now() - interval '1 year';
  delete from public.player_blocks where blocker_is_guest and created_at < now() - interval '180 days';
$$;

-- A game that ends here keeps what any finished game keeps: nobody's age, and "agreed" only for an adult.
-- Rows in game_updates hold only what changed since the deal, which the two flags never do.
create or replace function public.mark_stale_games_abandoned(stale_after interval default '2 hours')
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  updated_count integer;
begin
  update public.rooms
  set    status = (case when status = 'waiting' then 'cancelled' else 'abandoned' end)::public.room_status,
         game_state = case when status <> 'waiting' and jsonb_typeof(game_state->'players') = 'array' then
           jsonb_set(game_state, '{players}', (
             select coalesce(jsonb_agg(case
                 when seat.value->'adult' = 'true' then seat.value - 'adult'
                 when jsonb_typeof(seat.value) = 'object' then seat.value - '{adult,agreed}'::text[]
                 else seat.value end order by seat.place), '[]')
             from jsonb_array_elements(game_state->'players') with ordinality as seat(value, place)))
           else game_state end
  where  (status in ('in_progress', 'starting') and updated_at < now() - stale_after)
     or  (status = 'waiting' and updated_at < now() - interval '24 hours');

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

-- Supabase Auth deletes the user with a role that has no rights on these tables.
create function public.forget_deleted_player() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- A merge that runs now would write rows that the statements below do not see.
  perform pg_advisory_xact_lock(hashtextextended('merge_guest_safety', 0));
  delete from public.player_blocks where blocker_id = old.id or blocked_id = old.id;
  update public.player_blocks set copied_to = array_remove(copied_to, old.id) where old.id = any(copied_to);
  -- A name restriction holds what the player typed and has no use without the account.
  delete from public.player_restrictions where player_id = old.id and kind = 'name';
  delete from public.room_players where player_id = old.id;
  delete from public.room_voice_sessions where player_id = old.id;
  delete from public.room_lines where player_id = old.id;
  update public.player_reports set reporter_id = null where reporter_id = old.id;
  return old;
end $$;
create trigger forget_deleted_player after delete on auth.users
  for each row execute function public.forget_deleted_player();

-- A changed result type needs a new function.
drop function public.leaderboard_entries();
create function public.leaderboard_entries()
returns table(display_name varchar, avatar_id varchar, wins integer, losses integer, games_completed integer, user_id uuid)
language sql stable set search_path = '' as $$
  select p.display_name, p.avatar_id, s.wins, s.losses, s.games_completed, s.user_id
  from public.user_stats s join public.user_profiles p on p.id = s.user_id
  where s.games_completed >= 5
  order by s.wins desc, s.games_completed desc, s.user_id
$$;

revoke all on function
  public.player_safety(uuid[]),
  public.save_safety_answer(uuid, text, integer),
  public.merge_guest_safety(uuid, uuid),
  public.record_room_players(uuid, text, jsonb),
  public.capture_game_taunts(uuid, uuid, jsonb),
  public.submit_player_report(jsonb),
  public.apply_moderation(uuid, uuid, text, text, jsonb),
  public.claim_report_alert(),
  public.finish_report_alert(text),
  public.purge_player_safety(),
  public.forget_deleted_player(),
  public.leaderboard_entries()
  from public, anon, authenticated;
grant execute on function
  public.player_safety(uuid[]),
  public.save_safety_answer(uuid, text, integer),
  public.merge_guest_safety(uuid, uuid),
  public.record_room_players(uuid, text, jsonb),
  public.capture_game_taunts(uuid, uuid, jsonb),
  public.submit_player_report(jsonb),
  public.apply_moderation(uuid, uuid, text, text, jsonb),
  public.claim_report_alert(),
  public.finish_report_alert(text),
  public.purge_player_safety(),
  public.leaderboard_entries()
  to service_role;

commit;

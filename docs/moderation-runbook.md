# Moderation runbook

This is for the one or two people who answer reports on Literati. The review page is `/moderation` on the website. It is in English and not in the Android app.

Two promises are in the [Terms](../frontend/public/terms.html): a first look at every report within 72 hours, and an answer to an appeal within 7 days.

This repository is public. Keep names, IDs, notes and report texts out of issues, commits and pull requests.

## Add a moderator

1. The person signs in to Literati once, so that they have an account.
2. Run this in the Supabase SQL editor with their email address. It has to return one row.

```sql
insert into public.moderators (user_id)
select id from auth.users where lower(email) = lower('person@example.com')
returning user_id;
```

3. They open `/moderation` while signed in. Everyone else gets the page for a missing address.

During an outage of the database or the sign-in, moderators get that page too. Reload it later.

To remove one:

```sql
delete from public.moderators
where user_id = (select id from auth.users where lower(email) = lower('person@example.com'))
returning user_id;
```

## Look at a report

An email comes only when a report is newer than the last email. Nothing reminds you of a report you put off, and that report can miss the 72 hours. So open `/moderation` at least every second day, also because an email can fail.

1. Read the whole list first. It shows the oldest report first. Take threats and anything about a child before the rest.
2. Open the person. Read the open reports, the names, the lines and the earlier actions. Press Play to hear a line.
3. Decide on what you can see. A note is what one player says happened. The number of reports is not proof.
4. For a voice report you have the note and the times people were in the call. There is no recording.
5. Pick an action. All open reports are ticked, so untick the ones it does not answer. Write why in the note. The next moderator needs the reason.

If someone is in danger now, call the police. Leave the report open until they have what they need. The server deletes a report 90 days after it is closed.

Do not tell a player that a report started an action, or who sent one. The app does not tell them either.

## Actions

Voice off, Lines off and Suspend last 1, 7 or 30 days, or until lifted. Use the mildest one that stops the problem.

| Action | What happens |
|---|---|
| Dismiss | The ticked reports close. Nothing changes for the player. |
| Remove name | Nobody sees the name again. An account gets an app-made name until the player picks another. A guest is asked for another name and stays the same guest. |
| Remove line | The line and its recording are deleted, also in running games. The player cannot save that text again. This cannot be undone. |
| Voice off | The player is taken out of the call and cannot join one. They can still play. |
| Lines off | The player cannot make custom lines, and nobody hears the ones they have. They can still play. |
| Suspend | The player loses their seat and cannot take one in any room. In a game, a bot plays that seat for good. |
| Clear age answer | The account counts as one without an answer. Read [A wrong age answer](#a-wrong-age-answer) first. |
| Lift | One restriction ends. Others of the same kind stay in force. After a suspension, the player can join new rooms but does not get the old seat back. |

### No answer came

An action that got no answer may have been saved. The page says so. Look under "Earlier actions" first, and send the action again only if it is not there. If the button reads **Load the case again**, what you see may be old. That button loads the case and sends nothing.

### Not confirmed yet

This box at the top means that the action is saved and in force, but one part did not confirm. Press **Retry**. The box names the part:

| Part | What may still be open |
|---|---|
| The memory of the server | The server could not read the player's rules again. |
| The screens of people at the table | A running game has not saved the change. |
| The voice call | Daily has not confirmed that the player is out of the call. |
| The recording in storage | The clip may still be at its web address. |
| The seat in the room | The game has not saved that a bot plays the seat. |

Stay on the page until the box is gone. A reload removes it and its Retry button. The next steps are for the voice call and the recording, if you reloaded the page or the server restarted in the meantime. After a restart, look at the call in Daily.

**The voice call:** send **Voice off** for 1 day, also for a suspended player. Untick the reports it does not answer. Then look at the call on the Sessions page of Daily's dashboard. The call's name starts with the room code, and the player's user ID there is their player ID. If they are still in the call, ask the owner to run this. The owner has the key.

```sh
curl https://api.daily.co/v1/rooms/CALL_NAME/eject \
  -H "Authorization: Bearer DAILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"user_ids": ["PLAYER_ID"]}'
```

This Voice off is a second restriction. If you lift the first one within that day, lift this one too.

**The recording:** the page has no Remove line button for a line that is already removed. In Supabase, open **Storage → custom-taunts** and the folder with the player ID as its name. Delete the file by hand. Its name is the line ID, which the page does not show. This query gives the full path:

```sql
select created_at, detail->>'audioPath' as audio_path
from public.moderator_log
where player_id = 'PLAYER_ID' and action = 'remove_line'
order by created_at desc;
```

If the file is not there, it is already deleted.

### Removed recordings

A removed clip leaves running games at once. Its web address usually stops working within a minute. A browser that already played it can keep a copy for up to an hour. Backups keep it until they are deleted.

### A wrong age answer

Someone may write that their account has the wrong age answer, for example because a parent and a child share a phone. Only accounts have a saved answer that you can clear.

Press **Clear age answer**. The question on the page says what the account cannot do until there is a new answer. Then ask the player to update the app and open it again. It asks for their age.

If someone says that the account belongs to a child under 13, do not clear the answer. Go to [Delete an account](#delete-an-account). It starts with a check of who asks.

### Guests

An action on a guest counts for that guest. It reaches their account the next time the app opens signed in on the device where they played as a guest.

## Appeals

Appeals come to `literati.support@gmail.com`. Answer within 7 days.

1. Search for the player on `/moderation` by exact name or player ID. A name they used in a room works too. The result shows the name they have now.
2. Read the earlier actions and their notes. If two of you moderate, the one who did not act decides.
3. To accept it, press Lift. Then check for a second copy, because a restriction on a guest is copied to their account at sign-in and lifting one does not lift the other. Put the player ID from the page into this query. It returns the other IDs with a copy.

```sql
select distinct twin.player_id
from public.player_restrictions as own
join public.player_restrictions as twin
  on twin.player_id <> own.player_id
  and (twin.kind, twin.created_at, twin.created_by) = (own.kind, own.created_at, own.created_by)
  and twin.name_key is not distinct from own.name_key
where own.player_id = 'PLAYER_ID';
```

4. Search for each ID it returns and lift the restriction there too.
5. Answer the player. Say what changed, or that it stays and until when. Do not mention reports.

A player whose suspension you lift can join new rooms. They do not get their old seat back. A removed line does not come back, and its text stays refused.

## Delete an account

Check who asks before you delete anything. The account's sign-in address decides. You find it in Supabase under **Authentication → Users**.

- **The player asks:** the email has to come from the sign-in address.
- **A parent or guardian asks for a child under 13:** the email comes from the sign-in address, or you write to that address and get a yes from there.
- **It is clear that the player is under 13, but no yes came from that address:** suspend them until lifted and write to the address. Do not delete the account yet. If nobody answers, ask the owner.

Then delete it:

1. Find the player on `/moderation` and copy the player ID. Then get them out of their game and their call. The page does not show if someone is playing now.
   - **The player asked:** do not suspend them, because that leaves new records about someone who wants their data gone. Ask them to press **Abandon game** if they are in one, and to close the app on every device. Go on when they confirm.
   - **Someone else asked, or the player is clearly under 13:** suspend them for 1 day, or until lifted as the list above says. Untick the open reports in that question, because step 2 deals with them. Wait until no "Not confirmed yet" box is left.

   Do not delete an account that still has a seat in a running game. If a late event still writes a room or voice record with the player's ID, the daily cleanup deletes it after 30 days. A game that ends after the deletion loses the player's ID, name and lines at the next daily cleanup.
2. Close their open reports. The 90 days only start when a report closes. If a report about them is about danger to someone, finish that first.
3. In Supabase, open **Storage → custom-taunts** and delete the folder with the player ID as its name. Nothing deletes these recordings for you. Do this before step 4.
4. Open **Authentication → Users**, find the ID and delete the user. If it fails, try again. Two deletions at the same time can stop each other.
5. Search for the ID on `/moderation` again. You find nobody, or only what the reports, restrictions and the log still hold. Lift a restriction that has no end date, so that its record is deleted after one year.
6. Answer the email. Backups keep a copy for up to seven days, or longer in a copy taken before a database change.

This deletes the profile, age group, stats, lines, blocks, room and voice records and removed names. It takes the ID off the reports the player sent and out of the reward records. In saved games the player gets a random ID, a new one in each game, and the name "Deleted player". Their lines go. The avatar, moves and scores stay.

These stay:

- Reports about the player, for 90 days after they close.
- The moderator log, for one year.
- A voice, lines or suspension restriction, for one year after it ends or is lifted. One without an end date stays until you lift it.
- This month's voice time, until someone uses voice in a new month.
- Blocks the player made as a guest, until they are 180 days old, and the games they played as a guest. Both are under the guest's ID, and the statement for [a guest](#a-guest) removes them.

### A guest

A guest has no account to delete. Room records go after 30 days, and blocks the guest made after 180 days. Saved games keep the guest's ID and name until you run the statement below.

To remove all of it now, ask for the name and the day they played, and find the guest on `/moderation`. Close the open reports about them first, because this also deletes the room records you need to check one. Wait until they are in no running game. Then run this with their ID:

```sql
begin;
delete from public.player_blocks where blocker_id = 'PLAYER_ID';
delete from public.room_players where player_id = 'PLAYER_ID';
delete from public.room_voice_sessions where player_id = 'PLAYER_ID';
delete from public.room_lines where player_id = 'PLAYER_ID';
update public.player_reports set reporter_id = null where reporter_id = 'PLAYER_ID';
select public.forget_player_games('PLAYER_ID');
commit;
```

These stay:

- Blocks that others put on the guest, restrictions and removed names. The guest keeps the same ID, so deleting those would take protection away from other players.
- Reports about the guest, for 90 days after they close.
- The moderator log, for one year.

## Check the alerts

Alert emails go to `literati.support@gmail.com`, at most one every 15 minutes. They say how many reports are waiting and link to the page. They hold no names, notes or IDs.

The top of `/moderation` says when alerts are off, or when the last email failed. Reports are saved either way.

- **Alerts are off:** set both `RESEND_API_KEY` and `SAFETY_ALERT_FROM` on Render. The sender's domain has to be verified in Resend.
- **The last email failed:** the page shows Resend's reason. The server tries again by itself.

## Roll back

Going back to the old version ends every check. The old backend ignores blocks, suspensions and age answers. Do it only when the new version is worse than that.

1. Redeploy the last commit from before player safety on Render. Wait until `/health` answers and a room opens. Then do the same on Vercel.
2. **Stop here and leave the tables.** The old backend works with them. Blocks, reports and restrictions are there when the new version comes back.
3. Run this in the SQL editor once a day until then. The old backend does not run the daily cleanup. A game that was running at the rollback also keeps a mark on each player that says if they are 18 or over. The second statement removes it once the game has ended.

```sql
select public.purge_player_safety();

update public.rooms set game_state = jsonb_set(game_state, '{players}', (
  select jsonb_agg(case
      when seat.value->'adult' is null then seat.value
      when seat.value->'adult' = 'true' then seat.value - 'adult'
      else seat.value - '{adult,agreed}'::text[] end order by seat.place)
  from jsonb_array_elements(game_state->'players') with ordinality as seat(value, place)))
where status in ('completed', 'cancelled', 'abandoned')
  and jsonb_path_exists(game_state, '$.players[*].adult');
```

### Remove the tables

Do this only if player safety will not come back. It deletes every block, open report, restriction and log entry.

1. Confirm that the old backend runs. The new one lets nobody into a room without these functions. Then run the daily SQL above once more, at least a day after the rollback.
2. Run **Back up Literati** with `pre-migration` and wait for it to succeed. See [Back up and recover](backup-recovery.md).
3. Run all of this at once in the SQL editor. The order matters. It first restores the functions that use the new tables, because account deletion and the start of a game would fail without them. If it stops with a lock timeout, nothing has changed. Run it again.

```sql
begin;
-- While this waits for a lock, the site waits behind it. It stops instead, changes nothing and can be run again.
set local lock_timeout = '5s';

-- Takes its trigger on auth.users along. "drop trigger" can be refused there.
drop function public.forget_deleted_player() cascade;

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
  return p_recordings;
end $$;

drop function public.leaderboard_entries();
create function public.leaderboard_entries()
returns table(display_name varchar, avatar_id varchar, wins integer, losses integer, games_completed integer)
language sql stable set search_path = '' as $$
  select p.display_name, p.avatar_id, s.wins, s.losses, s.games_completed
  from public.user_stats s join public.user_profiles p on p.id = s.user_id
  where s.games_completed >= 5
  order by s.wins desc, s.games_completed desc, s.user_id
$$;
revoke all on function public.leaderboard_entries() from public, anon, authenticated;
grant execute on function public.leaderboard_entries() to service_role;

create or replace function public.mark_stale_games_abandoned(stale_after interval default '2 hours')
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  updated_count integer;
begin
  update public.rooms
  set    status = (case when status = 'waiting' then 'cancelled' else 'abandoned' end)::public.room_status
  where  (status in ('in_progress', 'starting') and updated_at < now() - stale_after)
     or  (status = 'waiting' and updated_at < now() - interval '24 hours');

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

drop function
  public.player_safety(uuid[]),
  public.save_safety_answer(uuid, text, integer),
  public.merge_guest_safety(uuid, uuid),
  public.record_room_players(uuid, text, jsonb),
  public.submit_player_report(jsonb),
  public.apply_moderation(uuid, uuid, text, text, jsonb),
  public.claim_report_alert(),
  public.finish_report_alert(text),
  public.purge_player_safety();

drop table
  public.player_blocks,
  public.player_restrictions,
  public.removed_lines,
  public.room_players,
  public.room_voice_sessions,
  public.room_lines,
  public.player_reports,
  public.moderators,
  public.moderator_log,
  public.report_alerts;

alter table public.user_profiles
  drop column age_group,
  drop column rules_version,
  drop column rules_agreed_at,
  drop column age_answered_at;

commit;
```

4. Check that a new game starts, the leaderboard opens and a test account can be deleted.
5. From now on, deleting an account leaves its ID, name and lines in saved games. Run `select public.forget_player_games('PLAYER_ID');` after each deletion.

To bring player safety back later, run `20261223090000_player_safety.sql` and then `20261224090000_forget_deleted_players.sql` from `backend/supabase/migrations/` again before you deploy the new backend. If it stops with a lock timeout, nothing has changed. Run it again.

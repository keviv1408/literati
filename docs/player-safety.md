# Player safety

Every player answers an age question and agrees to the rules before a room. They can mute, block and report other players. Moderators act on reports at `/moderation`. The [moderation runbook](moderation-runbook.md) says how to do that work, and how to roll back.

There is no live voice moderation. Nobody listens to calls, nothing records them, and no number of reports turns anything off by itself.

## Where things live

| Part | Place |
|---|---|
| Tables and functions | `backend/supabase/migrations/20261223090000_player_safety.sql`, `20261224090000_forget_deleted_players.sql` |
| What each player may do, in memory | `backend/src/safety/policy.js` |
| What one player may see of the others | `backend/src/safety/views.js` |
| Check before a new seat | `backend/src/safety/requireSeat.js` |
| Text check, app-made names, rules version | `backend/src/safety/textRules.js`, `names.js`, `rules.js` |
| Who was where, and the daily cleanup | `backend/src/safety/records.js` |
| Reports and alert emails | `backend/src/safety/reports.js`, `alerts.js` |
| Moderator actions | `backend/src/safety/moderation.js` |
| Changes sent to running lobbies, games and calls | `backend/src/safety/live.js`, `voiceLimits.js` |
| HTTP | `backend/src/routes/safety.js`, `moderation.js` |
| Age step, blocks, mutes and the report form | `frontend/src/contexts/SafetyContext.tsx`, `frontend/src/components/safety/` |
| Player's Safety page | `frontend/src/app/safety/` |
| Review page, web only, in English | `frontend/src/app/moderation/`, `frontend/src/components/moderation/` |

Only the backend can read or write the safety tables. They have RLS on and no grants for `anon` or `authenticated`.

Run the SQL before you deploy the backend that needs it. If it stops with a lock timeout, nothing has changed. Run it again.

## The age answer

The device turns the age into a group and sends only the group. The device keeps a guest's answer (`frontend/src/lib/safetyAnswer.ts`), and an account keeps its own in `user_profiles`. Several people may share a device, so neither one ever becomes the other, and each account is asked once. The stop after an answer under 13 counts for every guest on the device and for every account without an answer.

What each group may do:

- **Under 13:** no seat in any room.
- **No valid answer:** no new seat. A player keeps the seat they have in a running game.
- **13 to 17:** play with an app-made name. They see app-made names for other players and no custom lines. They have no voice and no custom lines of their own.
- **18 or over:** play with a typed name, and see the names and custom lines of others. With an account they also have voice and their own custom lines.

## Policies and views

A policy holds one player's age group, rules version, restrictions, removed names, removed lines and blocks. The server loads it from the database before the player takes a seat. If the load fails, the player does not get the seat and the app tries again.

The game state keeps the real names and lines. `viewFor(viewerId, players)` decides what one player gets when a message goes out, so hidden content never reaches their device. Players who may see the same things share one message. Its key is `full` or `safe`. Everyone else gets a message of their own.

Send every name and line through a view. That includes a new socket message, a new HTTP reply and a new list of players.

## Blocks

- The blocker stops seeing the other player's name and custom lines.
- In voice, neither hears the other.
- The blocked player is not told.
- A block removes nobody from a room.

A mute stays on the device. The server never learns about it.

## Voice

Only accounts of players who are 18 or over can join voice (`canUseVoice` in `policy.js`). Daily gets the name "Player" and the player's ID. `voiceLimits.js` tells Daily who must not hear whom: in the token when someone joins, and in the running call when a block changes. It tries again when Daily does not take a change. The app checks the same on its side. It leaves the call if Daily does not confirm a block.

Set `DAILY_WEBHOOK_HMAC` in production. Daily's webhook tells the server who joined and left. The server uses it to check everyone who joins, and to save the voice times that a report shows. The README describes the setup.

## Guests

A guest's ID comes from a recovery key in their browser. The same browser gives the same guest, also after a rename or a server restart. To keep someone out of a game, make a new room and share the new code.

The server keeps a guest's age answer in memory, and in the saved game while it runs. Restrictions and blocks are in the database under the guest's ID. When the guest signs in on that device, the app asks the server to merge. The account gets a copy of the guest's blocks and restrictions, and whoever blocked the guest also blocks the account. The guest keeps everything, because a game in another tab goes on as the guest. From then on the two copies are separate: lifting one leaves the other in force. A later merge copies only what is new, so it does not bring back a block that was lifted. Someone who blocked the guest sees two rows in their list, the guest and the account.

## One server process

Policies, guest sessions, and the queues for live changes are in the memory of the one backend process. A second process would not learn about a block or a suspension made through the first. Before you run two, move that state out or send changes between them.

A restart loses nothing that is saved. Policies load again when players come back.

## Moderator actions

`moderation.js` saves an action and its log entry in one database call. Then it brings the change to everyone online in steps: the player's policy, the screens, the voice call, the seat and the recording. The page lists a step that did not confirm, and Retry runs the steps again. A step follows the player's policy of that moment, so a retry never brings back something that was lifted.

`/api/moderation` answers 404 to everyone who is not a moderator, and also when it cannot check.

## Alerts and cleanup

After a report, and every five minutes, the server checks if an alert email is due. It sends at most one every 15 minutes, with the number of open reports and a link. It needs `RESEND_API_KEY` and `SAFETY_ALERT_FROM`. Without them the report is still saved and the review page shows a warning.

`purge_player_safety()` runs once a day and deletes what is past its date. A trigger on `auth.users` removes a deleted player's records and calls `forget_player_games`, which takes them out of finished games and reward records. It leaves a running game alone, because the server would write it back. The daily cleanup does those once they have ended.

## Change these together

| When you change | Also change |
|---|---|
| The rules on the age screen | `RULES_VERSION` in `rules.js`, the version in `frontend/src/lib/safetyAnswer.ts`, the Community rules in `frontend/public/terms.html` |
| What is kept, or for how long | the SQL, `frontend/public/privacy.html`, the runbook, the data safety form in Play Console |
| The 72 hours for a report or the 7 days for an appeal | `terms.html`, the runbook, and `safety.report.thanks` or `safety.notice.appeal` in the five files in `frontend/src/locales/` |
| The 30 days for people you shared a room with | `SHARED_FOR_MS` in `records.js`, `purge_player_safety`, `terms.html`, `privacy.html`, and `safety.report.errors.notShared` and `safety.page.recentHelp` in the five locales |
| The 12 months for an answer of 13 to 17 | `TEEN_ANSWER_MS` in `rules.js`, `save_safety_answer`, `_TEEN_ANSWER_MS` in `safetyAnswer.ts`, `privacy.html` |
| The 1, 7 or 30 days of a restriction | `DAYS` in `moderation.js`, `_LENGTHS` in `ModerationActions.tsx`, `Days` in `moderationApi.ts`, `terms.html`, the runbook |
| A new moderator action | `ACTIONS` in `moderation.js`, `apply_moderation`, `Action` in `moderationApi.ts`, `texts.ts` in `components/moderation/`, the runbook |
| A new table with a player ID | `forget_deleted_player`, the purge, the statement for guests and the rollback in the runbook |
| A new place for a name, a line or a player ID in the saved game | `forget_player_games` and `backend/test/forgetDeletedPlayers.sql` |
| The app-made names | add nothing, move nothing and remove nothing in `nameWords.json`, and do not change `SKIPPED_NUMBERS` in `names.js`, because each name depends on its place in these lists |
| `textKey` | nothing. Do not change what it returns, because removed names and lines are saved under it |
| A new place that shows a name or a line | `views.js`, and a report button if players can see it |
| The anchors `community-rules` and `delete-account` | the app's links, and the Play listing for `delete-account` |

## Tests

```sh
cd backend && npx jest safetyPolicy safetyViews safetyReports safetyVoice safetyModeration --no-coverage
cd frontend && npx jest SafetyContext ModerationPage --no-coverage
```

`backend/test/playerSafety.sql` and `playerSafetyConcurrency.cjs` test the database functions. `backend/test/run-database-tests.sh` applies all migrations to an empty local PostgreSQL 17 and runs them.

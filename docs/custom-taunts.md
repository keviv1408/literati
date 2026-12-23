# Custom taunts

Signed-in players can generate 10 custom replies per UTC calendar month. They can spend all 10 on one character’s give-card replies or split them across characters and outcomes. Saved replies carry over from month to month. Equipping Mango opens Mango’s lines. Switching back to Sly restores Sly’s lines and recordings.

Each reply accepts 30 Unicode code points. Generate records it in English in the equipped character’s voice, checks the three-second duration limit, and publishes a versioned WAV. The editor clears the input after success and places a play button beside the saved text. “Add another line” opens an empty field for that outcome. Replaying, removing a line, and resubmitting the same saved text for the same character and outcome use no generations. Removing a line does not refund the original generation. Failed recordings leave the player’s monthly allowance intact. Save attempts are also limited to 12 per account per hour.

After the opening deal is saved, the server loads the equipped recordings in the background. Players can use stock replies immediately. Custom lines join the English replies once the database confirms the snapshot for this game. After a restart, the server restores that snapshot even if someone has since edited their recordings. The device picks one line from the combined set, and players who got the same custom lines get the same pick. A player who may not hear someone’s custom lines never receives them and hears a stock reply. Other locales use stock replies. Batch replies display the card and caption without playing reply audio. There are no synthesis calls during turns.

## Checks and removed lines

The server checks each text against word lists before it reserves a recording. A refused text uses no generation. It checks saved lines again when a game loads them and when a line goes to a player, so a line can stop playing after the lists change.

A moderator can remove a line. This deletes its saved text and WAV, takes it out of running games, and keeps the player from saving the same text again. The generation is not refunded. The editor shows a notice in the line’s place until the player clears it. Until then `removed_lines` keeps the character, outcome and slot number. After that it keeps the line ID, a simplified copy of the text, the WAV’s path and the date, for as long as the account exists.

A moderator can also turn off custom lines for a player. Their saved lines stay and play again once the restriction ends. Clearing a line always works.

For 30 days, `room_lines` records each line a game loaded, so that a moderator can check a report. See [Player safety](player-safety.md).

## Shared recording budget

Literati admits new recordings against 30,000 credits across all players in any rolling 31 days. Every avatar uses Eleven v4 Turbo for custom taunts. At the standard API rate of half a credit per character, ten 30-character recordings cost 150 credits. Some Voice Library voices have a custom multiplier. The database reserves 60 credits per request before synthesis. [ElevenLabs pricing](https://elevenlabs.io/pricing) · [Voice rate multipliers](https://elevenlabs.io/docs/help-center/product/voices/voice-library/what-are-custom-rates-and-credit-multipliers)

The server replaces the hold with the provider’s reported `character-cost`, rounded up, even if the generated clip is too long or fails to upload. A timeout or missing cost leaves the hold in place. A confirmed failure before synthesis releases it. When fewer than 60 credits are available, the editor shows the shared recording limit. Players can still clear or replay recordings. Each reservation falls out of the budget after 31 days.

## Release setup

- Apply `20261203092355_game_taunt_snapshots.sql` before deploying the background loading change. It adds a private snapshot table and the function that saves recordings independently of game moves. The previous backend can run with this migration applied.
- Migration `backend/supabase/migrations/20261129135105_custom_taunts.sql` was applied to the `literati` Supabase project through MCP on 2026-11-29. It creates server-managed quota/retirement tables, service-only RPCs, and the public `custom-taunts` media bucket. Other environments must apply it before deployment.
- Apply `backend/supabase/migrations/20261203060000_taunt_recording_budget.sql` before rolling out the new backend. The shared ledger begins at migration time. The new backend requires a confirmed reservation before synthesis.
- Apply `20261203063841_avatar_taunt_recordings.sql` before deploying the per-character backend and editor. It copies each current recording to the avatar that voiced it and reuses its WAV. Successful generations already made this UTC month count toward the new allowance of 10. Accounts that have already used 10 or more get a fresh allowance the following month. Previously overwritten recordings lack the metadata needed to restore their text and character.
- Set a 30,000-credit quota on the dedicated taunt API key in ElevenLabs to cap provider-billed usage. The app sees only taunt traffic and learns the actual charge after synthesis. A voice surcharge above the 60-credit hold can take the ledger past 30,000, at which point it blocks new requests. [ElevenLabs API key quotas](https://elevenlabs.io/docs/api-reference/authentication)
- Set `ELEVENLABS_API_KEY` on the backend. It is never sent to the browser. No new frontend secret is required.
- Deploy the backend before the editor so the append endpoint is available when players open Settings. Existing games continue with their original snapshots.
- Verify a real signed-in account can save and replay a short line after deployment. Automated suites mock external synthesis. A separate live test through the backend generator produced a valid 0.96-second frog WAV for “Enjoy!” using the supplied local key; hosted saving/storage still needs release verification.

Replaced recordings are retained for at least seven days from retirement so running game snapshots remain valid. Subsequent saves best-effort delete expired retired recordings, while protecting current slots. Inactive accounts may retain old media longer until their next save. New WAVs can stay in a browser’s cache for five minutes, and older ones for an hour. Deleting an account does not delete its WAVs. The [moderation runbook](moderation-runbook.md) has that step.

## Validation

`backend/test/customTaunts.sql` contains transaction-rolled-back assertions for quotas, month reset, slot isolation, expired leases, repeated completion, free clear, Unicode limits, and client permissions. Run it with `psql -v ON_ERROR_STOP=1 -f backend/test/customTaunts.sql` against a disposable local Supabase-compatible database. It uses fixed fixture user IDs and must not be run against production.

Run `node backend/test/tauntBudgetConcurrency.cjs` against the same disposable database to check simultaneous saves against the account allowance and shared provider budget. It uses the standard PostgreSQL connection environment.

`backend/test/avatarTauntMigration.sql` exercises the upgrade itself. Run it on a disposable database at the preceding recording-budget migration. It seeds a saved Sly recording and a pending Mango request, applies the new migration, and checks the carried-over audio and usage.

Backend Jest tests cover provider PCM/WAV boundaries, authenticated routes, service failures and cleanup, snapshots, and rate limiting. Frontend tests cover the editor, saved-audio previews, token refresh, UTC reset while editing, custom reply selection and both game routes. Desktop and mobile browser smoke checks use fake accounts and local prerecorded audio.

# Custom taunts

Signed-in users can save two give-card replies and two denial replies. Each slot accepts 30 Unicode code points and four successful recordings per UTC calendar month, including the initial recording. Saving unchanged text with the same avatar, clearing, and replaying use no recording allowance. Saves are also limited to 12 attempts per account per hour to bound failed provider requests.

Save generates English audio in the saved avatar voice, validates a maximum duration of three seconds, and publishes a versioned WAV. The editor previews that saved WAV once and offers Replay. Browser autoplay rejection does not undo a successful save. Missing provider configuration and generation failures keep the previous working recording.

Games load a shared snapshot at start. Custom lines replace stock replies for the corresponding outcome when their recorded avatar matches the visible avatar. Settings updates apply to the next game. Other locales and batch requests retain their existing behavior. There are no synthesis calls during turns.

## Release setup

- Migration `backend/supabase/migrations/20261129135105_custom_taunts.sql` was applied to the `literati` Supabase project through MCP on 2026-11-29. It creates server-managed quota/retirement tables, service-only RPCs, and the public `custom-taunts` media bucket. Other environments must apply it before deployment.
- Set `ELEVENLABS_API_KEY` on the backend. It is never sent to the browser. No new frontend secret is required.
- Deploy the backend and frontend together after the avatar-turn-timing parent changes. Existing games continue with their original snapshots.
- Verify a real signed-in account can save and replay a short line after deployment. Automated suites mock external synthesis. A separate live test through the backend generator produced a valid 0.96-second frog WAV for “Enjoy!” using the supplied local key; hosted saving/storage still needs release verification.

Replaced recordings are retained for at least seven days from retirement so running game snapshots remain valid. Subsequent saves best-effort delete expired retired recordings, while protecting current slots. Inactive accounts may retain old media longer until their next save.

## Validation

`backend/test/customTaunts.sql` contains transaction-rolled-back assertions for quotas, month reset, slot isolation, expired leases, repeated completion, free clear, Unicode limits, and client permissions. Run it with `psql -v ON_ERROR_STOP=1 -f backend/test/customTaunts.sql` against a disposable local Supabase-compatible database. It uses fixed fixture user IDs and must not be run against production.

Backend Jest tests cover provider PCM/WAV boundaries, authenticated routes, service failures and cleanup, snapshots, and rate limiting. Frontend tests cover the editor, saved-audio previews, token refresh, UTC reset while editing, custom reply selection and both game routes. Desktop and mobile browser smoke checks use fake accounts and local prerecorded audio.

# Custom taunts

Signed-in users can save two give-card replies and two denial replies. Each slot accepts 30 Unicode code points and four successful recordings per UTC calendar month, including the initial recording. Saving unchanged text with the same avatar, clearing, and replaying use no recording allowance. Saves are also limited to 12 attempts per account per hour to bound failed provider requests.

Save generates English audio in the saved avatar voice, validates a maximum duration of three seconds, and publishes a versioned WAV. The editor previews that saved WAV once and offers Replay. Browser autoplay rejection does not undo a successful save. If ElevenLabs rejects a save for insufficient credits, the player sees a recording-credit message. The previous recording and the slot’s allowance are preserved.

Games load a shared snapshot at start. Matching English custom lines join the stock replies for that avatar and outcome. The game picks one line from that combined set for everyone at the table. Settings updates apply to the next game. Other locales use stock replies. Batch replies display the card and caption without playing reply audio. There are no synthesis calls during turns.

## Shared recording budget

Literati admits new recordings against 30,000 credits across all players in any rolling 31 days. The database reserves 60 credits before synthesis. That hold allows two credits for each of the 30 possible input characters. ElevenLabs lists standard API rates of one credit per character for v4 and half a credit for Turbo. Some Voice Library voices have a custom multiplier. [ElevenLabs pricing](https://elevenlabs.io/pricing) · [Voice rate multipliers](https://elevenlabs.io/docs/help-center/product/voices/voice-library/what-are-custom-rates-and-credit-multipliers)

The server replaces the hold with the provider’s reported `character-cost`, rounded up, even if the generated clip is too long or fails to upload. A timeout or missing cost leaves the hold in place. A confirmed failure before synthesis releases it. When fewer than 60 credits are available, the editor shows the shared recording limit. Players can still clear or replay recordings. Each reservation falls out of the budget after 31 days.

## Release setup

- Migration `backend/supabase/migrations/20261129135105_custom_taunts.sql` was applied to the `literati` Supabase project through MCP on 2026-11-29. It creates server-managed quota/retirement tables, service-only RPCs, and the public `custom-taunts` media bucket. Other environments must apply it before deployment.
- Apply `backend/supabase/migrations/20261203060000_taunt_recording_budget.sql` before rolling out the new backend. The shared ledger begins at migration time. The new backend requires a confirmed reservation before synthesis.
- Set a 30,000-credit quota on the dedicated taunt API key in ElevenLabs to cap provider-billed usage. The app sees only taunt traffic and learns the actual charge after synthesis. A voice surcharge above the 60-credit hold can take the ledger past 30,000, at which point it blocks new requests. [ElevenLabs API key quotas](https://elevenlabs.io/docs/api-reference/authentication)
- Set `ELEVENLABS_API_KEY` on the backend. It is never sent to the browser. No new frontend secret is required.
- Deploy the backend and frontend together after the avatar-turn-timing parent changes. Existing games continue with their original snapshots.
- Verify a real signed-in account can save and replay a short line after deployment. Automated suites mock external synthesis. A separate live test through the backend generator produced a valid 0.96-second frog WAV for “Enjoy!” using the supplied local key; hosted saving/storage still needs release verification.

Replaced recordings are retained for at least seven days from retirement so running game snapshots remain valid. Subsequent saves best-effort delete expired retired recordings, while protecting current slots. Inactive accounts may retain old media longer until their next save.

## Validation

`backend/test/customTaunts.sql` contains transaction-rolled-back assertions for quotas, month reset, slot isolation, expired leases, repeated completion, free clear, Unicode limits, and client permissions. Run it with `psql -v ON_ERROR_STOP=1 -f backend/test/customTaunts.sql` against a disposable local Supabase-compatible database. It uses fixed fixture user IDs and must not be run against production.

Run `node backend/test/tauntBudgetConcurrency.cjs` against the same disposable database to race eight accounts for the last hold. It uses the standard PostgreSQL connection environment.

Backend Jest tests cover provider PCM/WAV boundaries, authenticated routes, service failures and cleanup, snapshots, and rate limiting. Frontend tests cover the editor, saved-audio previews, token refresh, UTC reset while editing, custom reply selection and both game routes. Desktop and mobile browser smoke checks use fake accounts and local prerecorded audio.

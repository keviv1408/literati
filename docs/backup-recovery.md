# Back up and recover Literati

**Back up Literati** takes one encrypted snapshot a day. It starts at 00:17 UTC (09:17 JST) and again at 03:17 UTC. The second run only checks that day's copy, or makes it if the first run failed. Each snapshot contains the database and the bytes of every current Storage object. Daily keys cover the last seven UTC dates. A separate key protects the first snapshot for a migration until the owner marks that release verified.

## Owner setup

1. Create one **private R2 Standard** bucket. Leave public access, custom domains and expiry rules off. Create two S3 API tokens scoped to **this bucket only**. Choose **Object Read & Write** for backups and **Object Read only** for drills. [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)
2. Run `age-keygen -o literati-backup.agekey` on a trusted machine outside the repo. Save the identity file in the owner's password manager with a separate offline recovery copy. `age-keygen -y literati-backup.agekey` prints its public recipient. Keep previous identities until their last daily **and release** snapshots expire. [age](https://github.com/FiloSottile/age)
3. In an interactive Supabase `psql` session as `postgres`, create a dedicated reader. It needs to read all rows, including Auth and RLS-protected tables, and create temporary functions. Use a separate password generated in the password manager.

   ```sql
   CREATE ROLE literati_backup LOGIN BYPASSRLS;
   GRANT pg_read_all_data TO literati_backup;
   \password literati_backup
   ```

   The project normally grants `TEMPORARY` on database `postgres` to `PUBLIC`. If it was revoked, grant it to `literati_backup`. Use the dashboard's **session pooler** URI (IPv4, port 5432), replace the username with `literati_backup.<project-ref>`, URL-encode the password and use `?sslmode=verify-full`. The backup scripts verify the pooler hostname and load `backend/src/db/prod-ca-2021.crt` from the checkout. Capture holds a consistent snapshot across sessions. [Supabase connections](https://supabase.com/docs/guides/database/connecting-to-postgres) · [PostgreSQL predefined roles](https://www.postgresql.org/docs/17/predefined-roles.html)
4. In GitHub **Settings → Environments**, create `backup` and `backup-restore`. Restrict both to the `main` branch. Set the owner as required reviewer for `backup-restore`. Allow that owner to approve their own drill if they are the sole reviewer. Scheduled writes use the `backup` environment. Enter the values below using GitHub Settings. Set the repository variable `R2_BUCKET` last to enable the schedule.

| Where | Names | Values |
|---|---|---|
| Repository variables | `R2_ENDPOINT`, `R2_BUCKET` | Bucket's S3 endpoint from Cloudflare and bucket name |
| `backup` variables | `BACKUP_SUPABASE_URL`, `BACKUP_AGE_RECIPIENT` | Source project HTTPS origin and public `age1…` recipient |
| `backup` secrets | `BACKUP_DATABASE_URL` | Reader's session pooler URI |
| `backup` secrets | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Bucket-scoped write token pair |
| `backup-restore` secrets | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `BACKUP_AGE_IDENTITY` | Bucket-scoped read token pair and age identity file contents |

Literati's custom-taunts bucket allows public reads. Its object names come from the database snapshot. If private buckets are added, supply a server-side token authorized to read them as the `backup` environment secret `BACKUP_STORAGE_KEY`. The current setup needs no production Storage write key. Restore creates its own local service key. Protect workflow changes on `main` and leave Actions debug logging off.

## First backup and drill

1. Open **Actions → Back up Literati → Run workflow** on `main`. Choose `daily` and leave the release SHA blank. Wait for success.
2. Find the object in the private R2 dashboard under `snapshots/daily/`. Remove the leading `snapshots/` and trailing `.tar.gz.age` to get the selection, for example `daily/2026-12-02`.
3. Open **Actions → Restore a Literati backup**, select `main`, enter the ID and approve the environment. The job starts fresh PostgreSQL 17, Auth, PostgREST and Storage on the hosted runner. It rejects an occupied database. The database restore commits only after checking table counts, row fingerprints and permissions. The media step uploads every file to Storage and checks its SHA-256 by reading it back.
4. Check the results for the writer's grants and private checkpoint columns, a saved game opened through the backend's recovery code, an Auth identity and profile, reward ownership and player stats, and a linked WAV retrieved and decoded. An empty category is reported as incomplete and the drill exits unsuccessfully. Record the snapshot ID, drill run link and duration. A failed drill can be retried against a fresh target. Write down which stage failed, keeping database rows, dump output and object paths private.

The runner removes the drill volumes and temporary files. Public logs contain stage names and results. The workflows publish no backup artifacts, caches or output containing player data.

## Before a production migration

Run **Back up Literati** with `pre-migration` and the full 40-character release commit. Wait for a successful run before applying the migration. Copy the ID `release/<commit>` to the release record. Reuse the same SHA on migration retries. Keep the pin while testing the deployment, writer, saved room and account flows, and for as long as you need that exact rollback point. A daily can predate the last pre-migration changes or already contain the migrated state. When you accept the release and can give up the pre-migration copy, run `release-verified` with that SHA. It removes the matching pin only if the newest daily is at most two days old by UTC date and its ciphertext passes the checksum. Otherwise the pin stays. If the newest daily is too old, the run stops and names its date. Run a `daily` backup, then try again. A successful run prints the daily that covers the release.

R2 receives one conditional PUT after capture, compression and age encryption. A retry validates the first stored copy. A failed capture or upload leaves existing snapshots in place. Expiry runs after a successful daily readback, including a retry of a completed upload. Each archive owns its copy of the media, so removing a release or an expired day cannot strand another snapshot. A deleted source WAV stops entering new snapshots and its last backup copy expires with the last snapshot that contains it. No job removes production media. [R2 S3 operations](https://developers.cloudflare.com/r2/api/s3/api/)

The last inventory was 16.4 MB on disk and four Storage objects totaling 357,296 bytes. This makes a full daily copy reasonable. Production export size, egress and restore time still need measurement. Record the first R2 object size and check Supabase Usage after the first week. A daily schedule can lose changes since the last successful capture. Check missed or failed scheduled runs in Actions. GitHub turns off scheduled workflows in a public repository after 60 days without repository activity, so also check Actions for missed days. [GitHub schedule event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

## What the snapshot covers

The source's `public` schema, application data, migration ledger, Auth rows and identities share one PostgreSQL snapshot with the Storage inventory. This includes room checkpoints and the move journal, account profiles, reward receipts, taunts, voice usage, the writer role and grants, RLS policies, Auth signup triggers and the dashboard-created `ensure_rls` event trigger. The migration audit found duplicate early files, applied changes with different version IDs, and live objects missing from Git. Recovery uses the captured definitions. A fresh Supabase project supplies the managed Auth and Storage schemas and built-in roles. New snapshots record the Auth columns present at capture. The restore verifies the original field values, lets new target columns take their defaults, and tolerates a missing source column only when every captured value was NULL. A populated source table or value that the target cannot represent stops the restore. Use a compatible Auth version and retry into a fresh target. Older snapshots still use whole-row verification and can require the original Auth layout. The application schema, rows and permissions are checked before the database commits.

The media reader checks the size and ETag from the inventory. A file replaced or removed during capture fails the job. Literati stores versioned names and service-owned files in standard buckets. User-owned objects, custom object metadata and version-enabled buckets need a restore implementation for those features before they can be backed up with this tool. A single archive must fit an R2 PutObject request. [Supabase backup and restore](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)

## Owner-approved production recovery

1. Stop application writes and signups. Keep the old project, deployment, settings and any newer recoverable records. Do a drill of the selected ID. **Before cutover, the owner records approval** of the snapshot, covered time, changes lost since capture, drill results, target project and rollback destination.
2. Provision a **new, empty** Supabase project with a compatible PostgreSQL 17, Auth and Storage platform. Restrict access and keep production clients on the old project. Recreate required extensions and project settings. On a trusted machine, install PostgreSQL 17 clients, Python 3.12+, age, a current AWS CLI v2, Node 24 and the backend dependencies (`npm ci --prefix backend --omit=dev --ignore-scripts`). Load `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_BUCKET` and `BACKUP_AGE_IDENTITY` from the **read-only** recovery credentials. Set `PGDATABASE` to the fresh project's `postgres` session pooler URI with `?sslmode=verify-full`, `SUPABASE_URL` to its origin, and `SUPABASE_SERVICE_ROLE_KEY` to its service key. Verify the two URLs and key belong to that same empty project.
3. Run `python3 scripts/backup/run.py restore 'daily/YYYY-MM-DD'` with the approved ID. Keep the target isolated until the checks pass. If media restoration fails after the database commits, discard the failed **replacement** and retry into another empty project. The archive remains available.
4. Restore Auth site URL, redirect allowlist, Google OAuth client ID/secret and callback URL, SMTP, JWT signing keys or session reauthentication policy, Auth encryption keys where applicable, and API exposure settings. Reapply network restrictions, Storage service limits, and any project-specific secrets from the password manager. Generate the target's API keys and set a fresh password for `literati_game_writer` using `\password`. Recreate the backup reader for the new source. Check Render's `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `GAME_SAVE_DATABASE_URL`, and Vercel's `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`. Keep the provider and deployment credentials separately.
5. While writes are still paused, test the chosen deployment against the replacement. Sign in with a controlled Google account, resume a room, save a move through the pooled writer, check rewards and play a taunt. Existing game checkpoints may contain absolute audio URLs. If the Storage origin changes, preserve it through a controlled domain or update the origin of the captured `players[].customTaunts.{given,denied}[].audioUrl` fields on the replacement and verify playback of an existing game's recording. Preserve the versioned object paths. Record these deliberate post-restore changes.
6. Switch the approved Render and Vercel deployments, verify the same paths again, and reopen writes. Keep the old project read-only during verification. If checks fail, pause writes, account for new writes on the replacement, and return to the recorded deployment and data target. Update the backup source settings and complete a new daily drill before retiring the old project.
7. Release the Android app once Render uses the new project. The app's Supabase project is fixed when it is built. Set the repository variables `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` to the new project's origin and public key. Add the client ID in `ANDROID_GOOGLE_WEB_CLIENT_ID` to the new project's Google provider. Then push a new, higher tag on `main`, for example `android-v1.0.2`. The workflow stops if the built app holds any other Supabase project, and otherwise submits it to closed testing. Google reviews it before phones can update.

   **Phones that have not updated** still use the old project for accounts but call the same Render backend, which checks account tokens against the new project. With new signing keys, those tokens are refused. The player cannot create, join or resume a room, and opening one asks them to sign in again. Signing in again on the old app does not help, because it uses the old project. If you moved the old JWT signing keys, only sessions in the snapshot keep working. Stats and profiles are read from the old project, and nickname, avatar and language changes never reach the new one. Guests keep playing. The backend issues their tokens, and after a restart the app gets a new one with the same guest ID. Sign-out on an old install ends the session in the old project first. It fails while that project is read-only, paused or deleted, so after verification let the old project accept writes again and keep it running until phones have updated.

   **Check an updated phone.** Players have to sign in once more after the update. Sign in with Google and confirm the nickname, stats and rewards match the restored account. Join a room from an invite link, close the app, reopen it and resume the seat. Sign out. **Check a phone with the old version.** With new signing keys, confirm a signed-in player is refused. Once the old project accepts writes, sign out, join from an invite link and resume the seat as a guest.

   **To go back**, first follow the return steps in step 6, including the pause and the new writes on the replacement. Then set both variables to the old values and push another new tag. Play needs a higher version code each time, and the workflow takes it from the tag: `1.0.2` becomes `1000002`, so the next tag is at least `android-v1.0.3`. Phones that took the recovery release have the refused sign-in described above until they update again.

## Reproduce the fixture drill

With Docker, Supabase CLI 3.5.0, PostgreSQL 17 clients, Node 24, Python 3.12+, AWS CLI v2, jq, age and `moto[server]==5.1.19` on PATH, run the following from the repo root. Docker Desktop can expose fixture ports to the LAN. Use only synthetic data for this local test.

```sh
npm ci --prefix backend --omit=dev --ignore-scripts
scripts/backup/fixtures/drill.sh
```

The fixture creates a source and a separate restore target, serves S3 on loopback, generates its own keys and removes both stacks. It exercises expiry across missed dates, failed writes and readbacks, duplicate snapshots, release retirement, an occupied target, the reconstructed RLS event trigger and real application reads. Pull requests touching this workflow run the same drill on a standard GitHub runner.

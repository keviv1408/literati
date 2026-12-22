# Literati

Literati is an online, real-time version of the classic Literature card game. It supports private rooms, bots for empty seats, guest play, registered accounts, live game recovery, and optional voice chat.

## What It Includes

- Private rooms with shareable player invites
- 6-player and 8-player games
- Guest sessions and registered-user auth
- Bot filling for incomplete lobbies and rematches
- Persistent profiles and game stats via Supabase
- Optional Daily-powered voice rooms

## Game Rules

- Players: 6 players split into 3v3, or 8 players split into 4v4
- Deck: standard 52-card deck with 7s removed, leaving 48 cards
- Half-suits:
  - Low half: A-6
  - High half: 8-K
- Objective: collect all 6 cards of a half-suit across your team and declare it
- Win condition: all 8 half-suits are played, and the team that wins the most takes the game. If each team wins 4, the team that won High Diamonds takes it

## Tech Stack

- Frontend: Next.js, React, TypeScript, Tailwind CSS
- Backend: Express, WebSocket servers
- Data/Auth: Supabase
- Voice: Daily
- Tests: Jest

## Repo Structure

```text
literati/
├── frontend/   # Next.js app
├── backend/    # Express API + WebSocket game server
├── e2e/        # Playwright end-to-end tests
├── LICENSE
└── README.md
```

## Local Development

### Prerequisites

- Node.js 24
- npm
- A Supabase project
- A Daily account if you want voice chat enabled

### 1. Install dependencies

```bash
cd frontend && npm ci
cd ../backend && npm ci
```

### 2. Configure environment variables

Backend variables:

```bash
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_ANON_KEY=...
FRONTEND_URL=http://localhost:3011
PORT=3012

# Optional: voice chat
DAILY_API_KEY=...
DAILY_DOMAIN=...
# Optional for immediate usage updates
DAILY_WEBHOOK_HMAC=...
```

During the closed trial, each player gets 180 voice minutes per UTC month to use across games. Only time connected to a call counts. Players share a pool of 9,000 minutes per month. The player profile shows the time left after each call.

Apply the backend migrations to enable connected-time accounting. The backend uses Daily presence and meeting history to recover usage, including calls made before the migration. For immediate updates and exact durations for short calls, register `POST /api/voice/events` on the public backend with `participant.joined` and `participant.left`, set `retryType` to `exponential`, and use the same base64 secret for the webhook's `hmac` and `DAILY_WEBHOOK_HMAC`. [Daily webhook setup](https://docs.daily.co/reference/rest-api/webhooks)

Frontend variables:

```bash
NEXT_PUBLIC_API_URL=http://localhost:3012
NEXT_PUBLIC_SUPABASE_URL=...
NEXT_PUBLIC_SUPABASE_ANON_KEY=...

# Optional: PostHog tracking, leave empty to turn it off
NEXT_PUBLIC_POSTHOG_KEY=
```

Notes:

- The frontend runs on `http://localhost:3011`
- The backend runs on `http://localhost:3012`
- For Google sign-in, set the Supabase Site URL to the production web origin. Add the exact `/auth/callback` URL for production, the stable Vercel branch preview you test, and `http://localhost:3011/auth/callback` for local development. Start each sign-in from that same origin so the browser can finish it.
- For passwordless email, use [the Literati email template](backend/supabase/templates/email-sign-in.html) for both **Confirm signup** and **Magic Link** in Supabase Auth. Players can open the link or enter its one-time code in the original tab. The form also accepts a copied Supabase sign-in link from a link-only email.
- Voice routes are unavailable unless `DAILY_API_KEY` and `DAILY_DOMAIN` are set
- For Android Google sign-in, create a Web application OAuth client in the Literati Google Cloud project. Set its public client ID as `NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID` in `frontend/.env.local` for local APK builds and as the GitHub repository variable `ANDROID_GOOGLE_WEB_CLIENT_ID` for Play builds. In Supabase's Google provider, append this ID to the existing Client IDs list. Keep the web app's client ID first and nonce checks enabled.
- In the same Google Cloud project, register an Android OAuth client for `com.literationline.app` for each signing certificate. Local builds use the local signing key's SHA-1. Play installs use the app signing key's SHA-1 from Play Console. Test the Play build by signing in from Profile, reopening the app, then signing out and switching accounts.
- Build Android with the same `FRONTEND_URL` the backend uses for player invites. It defaults to `https://literationline.com` in the app. Rebuild the app if the public web origin changes.
- Android verifies room invites against `/.well-known/assetlinks.json` on that origin. The checked-in fingerprint matches the sideloaded test build. For a Play Store release, add the SHA-256 fingerprint of the Play app signing certificate to `frontend/public/.well-known/assetlinks.json`. Serve the file directly over HTTPS, then install the matching app build to test a shared `/room/ABC123` link.

### 3. Run the apps

In one terminal:

```bash
cd backend
npm run dev
```

In another terminal:

```bash
cd frontend
npm run dev
```

Then open [http://localhost:3011](http://localhost:3011).

## Android closed-test releases

Once the first closed release is live in Play Console, push a new version tag on the commit to release. For example, after merging the changes you want:

```sh
git fetch origin main
git tag android-v1.0.1 origin/main
git push origin android-v1.0.1
```

The **Android closed test** workflow builds and signs the bundle and submits it to Play’s default closed track (`alpha`). Google reviews releases as usual. Use a higher `major.minor.patch` for each release. For example, `1.0.1` sets the Play version code to `1000001`.

For the first release, create `com.literationline.app` in Play Console, enroll in Play App Signing, and upload the initial signed bundle. Under **Users and permissions**, grant the publisher service account access to this app with **Release apps to testing tracks**. For room links on Play-installed builds, add the SHA-256 fingerprint of the Play app-signing certificate to the website’s `assetlinks.json`.

GitHub stores the upload key and password in the `android-closed-test` environment. Its `PLAY_IDENTITY_PROVIDER` and `PLAY_SERVICE_ACCOUNT` variables select the Google identity used for publishing.

## Useful Scripts

Frontend:

```bash
cd frontend
npm run dev
npm run build
npm run lint
npm test
```

Backend:

```bash
cd backend
npm run dev
npm start
npm test
```

## Backend Surface Area

Main backend entrypoint: `backend/src/index.js`

Highlights:

- Host and join private rooms under `/api/rooms`
- Lobby and game WebSockets for private rooms
- Health endpoint at `/health`
- Startup recovery for stale in-progress games

## Database

Supabase migrations live in `backend/supabase/migrations`. Apply `20261203045620_approve_game_rematch.sql` before deploying host-started rematches. It saves the approved ballot so the host can start after a reconnect or server restart.

When upgrading to private games only, drain the old backend, apply `20261202040000_private_games_only.sql`, then start the new backend before accepting traffic. The migration clears spectator tokens and keeps saved games and ordinary waiting-room invites. It closes waiting matchmaking rooms and waiting lobbies with a previous game generation. Players in a game whose room code appeared in the old directory can still return and vote for a rematch. To invite new players after such a game, the host creates a fresh room.

The backend uses:

- service-role access for server-side room/game/admin operations
- anon-key access for user-facing auth flows

### Deleting an account

First check that `20261222183000_keep_rooms_of_deleted_accounts.sql` is applied. Without it, step 3 fails for anyone who hosted a room, and the daily backup stops because the recordings from step 2 are gone but their rows are not.

When a player asks for deletion, wait until they are not in a game. Then, in Supabase:

1. Open **Authentication → Users** and copy the player's user ID.
2. Open **Storage → custom-taunts** and delete the folder with that ID. Do this first: the rows that name the recordings go with the account.
3. Delete the user in **Authentication → Users**. The profile, stats and equipped rewards go too. Rooms the player hosted stay, without a host.

The user ID stays in `reward_finishes` and in this month's `voice_windows`. The nickname and taunt text stay inside saved games in `rooms.game_state`.

## Testing

There are separate test suites for frontend and backend.

```bash
cd frontend && npm test
cd backend && npm test
```

If you want to run a single test file:

```bash
cd frontend && npm test -- --testPathPatterns=GamePage
cd backend && npm test -- rooms.test
```

### End-to-end tests

`e2e/` holds Playwright tests for the game socket reconnect. They need Node.js 20 or newer and an installed Google Chrome. They do not start the apps: run the backend and frontend as in "Run the apps" above (ports 3012 and 3011), then:

```bash
cd e2e
npm ci
npx playwright test
```

The run takes about a minute, because one test waits out 30 seconds of silence on purpose. Each test creates one real room in the Supabase project that `backend/.env` points at.

## Reward sound credits

ElevenLabs provided the sparkling chimes for the reward popup and the short fanfare for unwrapping it. [Popup chimes](https://elevenlabs.io/sound-effects/achievement) · [Unwrap fanfare](https://elevenlabs.io/sound-effects/fanfare)

## Notes

- The root README is intended as the quick-start; framework-specific details can live closer to each app over time
- Work on a branch and open a pull request.

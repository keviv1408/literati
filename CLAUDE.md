# Literati — Codebase Architecture Reference

> Read this before exploring files. It will save you tokens.

## Quick Start

### Setup
```bash
# Install dependencies (run from root)
cd frontend && npm install
cd ../backend && npm install
```

### Development
```bash
# Terminal 1: Backend (port 3012)
cd backend && npm run dev

# Terminal 2: Frontend (port 3011)
cd frontend && npm run dev
```

Then open [http://localhost:3011](http://localhost:3011).

### Environment Variables

**Backend** (`.env`):
```
PORT=3012
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_ANON_KEY=...
FRONTEND_URL=http://localhost:3011
DAILY_API_KEY=...           # Optional: voice chat
DAILY_DOMAIN=...            # Optional: voice chat
DAILY_WEBHOOK_HMAC=...      # Optional: Daily tells the server who joins and leaves
RESEND_API_KEY=...          # Optional: email about new reports, needs both
SAFETY_ALERT_FROM=...       # Optional: its sender
```

**Frontend** (`.env.local`):
```
NEXT_PUBLIC_API_URL=http://localhost:3012
NEXT_PUBLIC_SUPABASE_URL=...
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
```

## Testing

```bash
# Frontend: Run tests with pattern
cd frontend && npm test -- --testPathPatterns=GamePage --no-coverage

# Frontend: Watch mode
cd frontend && npm test:watch

# Backend: Run tests
cd backend && npm test

# Backend: Watch mode
cd backend && npm test:watch

# Backend: Single file
cd backend && npm test -- rooms.test
```

**Key note**: Always use `--testPathPatterns` or `--no-coverage` to avoid slowness. Never run `npm test` alone without flags.

### End-to-end (`e2e/`, Playwright)

- The five existing tests: start both dev servers, then `cd e2e && npx playwright test`.
- `npm run soak:short` in `e2e/`: six browser players finish one game while the test cuts, freezes and refuses their sockets and restarts the backend. It starts its own backend and an in-memory Supabase stand-in, so stop the dev backend and keep the frontend on 3011. CI runs it on every PR that touches code. The soak backend plays ask animations and their final pause at 25× speed. Turn clocks, reconnects and backend restarts use real time.
- `npm run soak` in `e2e/`: the long soak, five games on the real Supabase project from `backend/.env`. By hand only, never in CI. Run it before merging a change to `backend/src/game/gameSocketServer.js`, `gameStore.js`, `gameState.js`, `disconnectStore.js`, `backend/src/ws/`, `backend/src/sessions/`, `frontend/src/lib/reconnectingSocket.ts`, `frontend/src/hooks/useGameSocket.ts` or `useReconnect.ts`. Stop the dev backend first (kill the nodemon parent too) and keep the frontend on 3011 (`cd frontend && npx next dev -p 3011 --webpack`). It runs with the same accelerated ask pacing as the short soak. `SOAK_SEED=<n> npm run soak` plays one game with that seed's kill plan; the server deals new cards each time.
- `npm run soak:unit`: the soak's own unit tests, no browser. `stack.spec.ts` starts the soak's backend and stand-in, so it needs the frontend on 3011 and 3012 and 54321 free: stop the dev backend first.
- `npm run soak:parts`: short diagnostic games, a few kills each, on the stand-in.

## Gotchas

### Bot Logic Fragility
Recent history has many bot-related reverts. Bot logic (`backend/src/game/botLogic.js`) is complex:
- Avoid touching bot decision-making without deep game knowledge
- Test changes thoroughly with 2-3 games before committing
- Check for "Simplify bot" patterns in commits before refactoring

### Disconnect/Reconnect Handling
Game state has multiple layers:
- `disconnectStore.js` — Tracks who's offline; gates reconnect
- `gameState.js` — In-memory ephemeral state (lost on restart)
- `gameStore.js` — Persistence layer (Supabase)

Mismatch between these causes desync. Always update all three if modifying disconnect behavior.

### Partial Declaration State
`partialSelectionStore.js` holds incomplete half-suit selections. If a player navigates away mid-declare, state persists. When modifying the declare flow, check if this store needs updates.

### Voice Chat (Daily)
Voice routes are **unavailable** unless both `DAILY_API_KEY` and `DAILY_DOMAIN` env vars are set. Routes under `/api/voice/*` silently fail without these. Test voice flows with full env config.

## Repo Structure

```
literati/
├── frontend/          # Next.js 16 App Router (TypeScript)
└── backend/           # Express + WebSocket server (JavaScript)
```

## Frontend (`frontend/src/`)

### Pages (App Router)
| Route | File |
|-------|------|
| `/` | `app/page.tsx` |
| `/auth/return/[roomCode]` | `app/auth/return/[roomCode]/page.tsx` |
| `/room/[roomCode]` | `app/room/[roomCode]/page.tsx` |
| `/game/[room-id]` | `app/game/[room-id]/page.tsx` |
| `/stats` | `app/stats/page.tsx` |
| `/settings` | `app/settings/page.tsx` |
| `/tutorial` | `app/tutorial/page.tsx` |
| `/profile/[username]` | `app/profile/[username]/page.tsx` |
| `/safety` | `app/safety/page.tsx` (recent and blocked players) |
| `/moderation` | `app/moderation/page.tsx` (review page, web only, English) |

### Key Files
| File | Purpose |
|------|---------|
| `src/lib/api.ts` | All HTTP calls to backend (`API_URL = process.env.NEXT_PUBLIC_API_URL`) |
| `src/lib/backendSession.ts` | Bearer token cache (localStorage) |
| `src/lib/guestSession.ts` | Guest session management |
| `src/lib/roomMembership.ts` | Track which rooms user has joined |
| `src/lib/kickedRooms.ts` | Track kicked room codes |
| `src/lib/audio.ts` | Sound effects |
| `src/lib/teamTheme.ts` | Team color theming |
| `src/hooks/useGameSocket.ts` | Main game WebSocket hook |
| `src/hooks/useRoomSocket.ts` | Room lobby WebSocket hook |
| `src/hooks/useReconnect.ts` | Auto-reconnect logic |
| `src/contexts/AccountContext.tsx` | Signed-in account state (Supabase) |
| `src/contexts/GuestContext.tsx` | Guest state |
| `src/contexts/SafetyContext.tsx` | Age step, blocks, mutes, report form |
| `src/hooks/useTurnIndicator.ts` | Whose turn it is |
| `src/types/game.ts` | Game state types |
| `src/types/room.ts` | Room types |
| `src/types/lobby.ts` | Lobby types |
| `src/types/user.ts` | User types |

### Key Components
| Component | Purpose |
|-----------|---------|
| `GamePlayerSeat.tsx` | Single seat in the game oval |
| `CircularGameTable.tsx` | 6/8 player table layout |
| `HalfSuitHand.tsx` | Player's hand (mobile+desktop) |
| `InlineDeclareTray.tsx` | Half-suit declaration UI |
| `InlineAskTray.tsx` | Ask card from opponent |
| `CountdownTimer.tsx` | Turn countdown timer |
| `DraggableLobbyTeamColumns.tsx` | Drag-to-assign teams in lobby |
| `CreateRoomModal.tsx` | New private room form |
| `RematchVotePanel.tsx` | Post-game rematch voting |
| `Avatar.tsx` | Player avatar display |
| `safety/` | Age and rules, Players list, block, report, notices |
| `moderation/` | Parts of the review page |

## Backend (`backend/src/`)

### HTTP Routes
| Route | File |
|-------|------|
| `/api/auth/*` | `routes/auth.js` |
| `/api/rooms/*` | `routes/rooms.js` |
| `/api/stats/*` | `routes/stats.js` |
| `/api/safety/*` | `routes/safety.js` |
| `/api/moderation/*` | `routes/moderation.js` |

### WebSocket Servers
| File | Handles |
|------|---------|
| `ws/roomSocketServer.js` | Room lobby WS (`/ws/room/:code`) |
| `game/gameSocketServer.js` | Game WS (`/ws/game/:roomId`) |

### Game Engine
| File | Purpose |
|------|---------|
| `game/gameEngine.js` | Core game logic (ask, declare, turns) |
| `game/gameState.js` | In-memory game state |
| `game/gameStore.js` | Game persistence layer |
| `game/botLogic.js` | Bot player AI |
| `game/halfSuits.js` | Half-suit definitions |
| `game/deck.js` | Card deck/dealing |
| `game/partialSelectionStore.js` | Partial declaration state |
| `game/disconnectStore.js` | Disconnect/reconnect tracking |
| `game/rematchStore.js` | Rematch vote state |

### Player Safety (`safety/`)
Read `docs/player-safety.md` before changing this. Send every player name and custom line through `views.js`.

| File | Purpose |
|------|---------|
| `safety/policy.js` | What each player may do, in memory |
| `safety/views.js` | What one player may see of the others |
| `safety/requireSeat.js` | Check before a new seat |
| `safety/textRules.js`, `names.js`, `rules.js` | Text check, app-made names, rules version |
| `safety/records.js` | Who was where, daily cleanup |
| `safety/reports.js`, `alerts.js`, `moderation.js` | Reports, alert email, moderator actions |
| `safety/live.js`, `voiceLimits.js` | Changes to running lobbies, games and calls |

### Other
| File | Purpose |
|------|---------|
| `middleware/auth.js` | JWT/bearer auth middleware |
| `game/botFiller.js` | Fill empty seats with bots |
| `sessions/guestSessionStore.js` | Guest session storage |
| `db/supabase.js` | Supabase client |

## Environment Variables

### Frontend (`.env.local`)
```
NEXT_PUBLIC_API_URL=http://localhost:3012
NEXT_PUBLIC_SUPABASE_URL=...
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
```

### Backend (`.env`)
```
PORT=3012
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_ANON_KEY=...
FRONTEND_URL=http://localhost:3011
```

## Agent Efficiency Rules

**Before reading files:**
- Check this reference first — most file locations are listed above
- Use `Grep` to find specific symbols before reading whole files
- Use `Glob` to confirm a file exists before reading it

**Scope discipline:**
- Only read files directly relevant to your AC
- Do not explore the full codebase to orient yourself — use this doc
- Prefer targeted reads (`offset`+`limit`) over reading entire large files

**Model selection:**
- Use `claude-haiku-4-5-20251001` for verification tasks: running tests, grepping, checking if files exist, reading to confirm a change was applied
- Use `claude-sonnet-4-6` only for implementation: writing new code, designing logic, fixing bugs
- When spawning sub-agents, default to Haiku unless the task requires reasoning or code generation

**Testing:**
- Frontend tests: `cd frontend && npm test -- --testPathPatterns=<name> --no-coverage`
- Backend tests: `cd backend && npm test -- <name>`
- Never run `npm test` without `--testPathPatterns` unless checking full suite

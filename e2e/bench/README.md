# Game message replay, December 1, 2026

The same recorded 68 commands produced identical player and spectator observations on base `2e6c5ff` and this branch. The new protocol removed 22.0% of messages and 23.0% of decoded bytes. Adding game-socket compression reduced WebSocket frame bytes by 51.8% overall. This is a local protocol comparison, not a production capacity result.

## Matched game

The fixture comes from the earlier PR #111 offline game: deal seed 20261126 and move seed 17. Its reconstructed commands were checked against the original saved history: 54 asks, eight declarations, six turn choices, final score 8-0. It includes successful and denied asks, eliminations, turn handoffs and game completion. The replay connects six guest players and one spectator, then replaces one player connection and the spectator connection after command 25. All credentials and recovery keys are synthetic.

| Protocol and transport | Messages | Decoded UTF-8 bytes | WebSocket frame bytes |
| --- | ---: | ---: | ---: |
| Base, delta-v1, compression off | 2,026 | 581,321 | 587,483 |
| Head, delta-v2, compression off | 1,580 | 447,683 | 452,055 |
| Base, delta-v1, compression only | 2,026 | 581,321 | 376,484 |
| Head, delta-v2, production compression settings | 1,580 | 447,683 | 283,137 |

Compression leaves message counts and decoded bytes unchanged. Protocol reduction alone saved 135,428 frame bytes; compression on the reduced messages saved another 168,918. Compression alone on the old protocol saved 210,999. These savings overlap and must not be added as percentages.

| Recipients | Base decoded / frame bytes | Head decoded / frame bytes, compression off | Head decoded / frame bytes, compression on |
| --- | ---: | ---: | ---: |
| Six players | 470,359 / 475,453 | 368,587 / 372,193 | 368,587 / 232,860 |
| One spectator | 110,962 / 112,030 | 79,096 / 79,862 | 79,096 / 50,277 |

All message counts and byte totals by type are in the committed [JSON results](results/). The final largest message type is `ask_result`: 126,339 frame bytes, 44.6% of the total. It now includes its public state changes, so its type total cannot be compared directly with the old ask-only event. The next cost is `turn_timer`: 51,448 bytes, 18.2%. Remaining `game_delta` messages mostly clear the ask handoff or publish separate turn choices. The old production report’s 46.6% state / 28.8% ask split is historical evidence; this fixture independently confirms those two categories dominate the uncompressed base, but does not reproduce that production distribution.

## What one ask sends

The real route is `ask_card` -> `_handleAskCard` -> validate -> commit draft/save acknowledgement -> hold for animation -> `broadcastMoveResult` -> `broadcastStateUpdate`. Failed saves still close for recovery without publishing the result or private hands.

- Legacy sockets receive the same result, full state, roster and owner hand updates as before. `delta-v1` sockets receive the same separate result and delta as before.
- `delta-v2` sockets receive one `ask_result` carrying the remaining public state and roster changes in `update`. `currentTurnPlayerId`, `lastMoveDetails` and seat turn flags are derived from the result. `lastMove` appears once.
- Only the asking and targeted owners receive private hand updates after a successful ask. Other players receive no hands. Spectators retain their existing full-hand visibility and receive changed hands separately.
- Spectators append the public history entry from the same result plus its original move timestamp. No assignment or other hidden history fields are added to that entry.
- Declaration results follow the same path. Failed-declaration details travel once in the new format and are expanded into the existing reveal event. Forced declarations are covered by unit tests.
- Every player or spectator init, reconnect and new deal remains a full snapshot. Negotiation is per socket via `updates=delta-v2`; older web and Android formats remain supported. An unknown version follows the legacy path.

The first recorded ask is Bench 1 asking Bench 6 for `11_h`, successfully. Before its handoff-clear phase, base sends 17 messages: seven results, seven public deltas, two owner hands and one spectator delta. Head sends ten: seven combined results, two owner hands and one spectator hand delta. The seven later handoff-clear deltas are unchanged. The real replay checks this card transfer against all recipient views.

The frontend expands combined frames before the existing `useGameSocket` handlers. Its exposed ask/declaration payloads are unchanged. The game page, SpectatorView, ask animations, reaction/audio/voice inputs and last-move ribbon therefore keep their existing input shape. The raw-message soak checker was also updated; it does not share the production decoder.

## What parity means

After every command and both connection replacements, `game-messages.cjs` compares every recipient’s public state, roster, owner hand/ask history or spectator hands/history against the real backend serializers. It checks that private spectator fields and guest recovery keys never reach players. It compares the complete ordered game history and final score with the fixture. Results are only recorded after the move’s handoff/timer events settle.

The normalized durable-view/result-payload hash is identical across base, new protocol, compression, mixed rooms and previous formats:

`95fcc7415348ec2afed089484b65e24174b416736901576fce472aab5c70c95d`

A separate Jest replay feeds the actual captured frames through `useGameSocket` and compares every exposed data field after the initial deal and each of the 68 commands, for all six players and the spectator. It covers delta-v2, compression, mixed rooms, delta-v1 and legacy against their corresponding baseline. It exercises same-instance network recovery when the recording’s replacement init arrives; the capture’s tab-replacement close notice is omitted for that recovery check. Separate reconnect tests cover stop codes. Legacy spectator initial clocks are compared with legacy base behavior, which intentionally differs from compact clients.

Only timestamps, expiry instants, voice event IDs and rematch round IDs are normalized in the hook comparison. Command-boundary parity does not prove every intermediate rendered frame or animation completion. Hook tests cover timer resets, animation payload/queue inputs, failed reveals and history; the offline browser soak checks the visible hands, turns, scores, socket loss and backend recovery.

Wire measurements parse actual outgoing WebSocket frames at the server TCP socket, after HTTP upgrade. They include WebSocket headers and compressed payloads, exclude HTTP handshakes, close control frames, TCP/IP and TLS overhead, and are checked against decoded message counts and sizes. They include init, replacement init, heartbeat and all ordinary game messages. Compression totals can vary slightly with generated timestamps and IDs. Ask animation timers are accelerated 250 times equally on base and head; these local runtimes are not production move latency.

## Compression cost

Only game sockets enable permessage-deflate: threshold 256 bytes, no context takeover in either direction, 10-bit windows, zlib level 3 / memLevel 4 and concurrency limit 4. Messages below the threshold stay raw, including heartbeats. Clients that decline compression still work. A 16 KiB decompressed command limit prevents compressed inputs from reaching the old 100 MiB default; compressed and uncompressed oversized-input tests expect close code 1009 before game mutation.

The transport benchmark replays the exact captured head payload strings in identical command batches. The server runs in a separate process from the clients. It records server CPU and memory, actual received socket bytes and time to deliver each burst to its last recipient. Each 70-socket run sends 158,000 messages, representing ten rooms and ten replay repetitions, with no think time. Local platform: Node v26.13.0 on macOS. These are one run per setting, not confidence intervals.

| Threshold | Frame bytes | Server CPU ms / 1,000 messages | Peak RSS MiB | RSS growth after GC, MiB | Burst p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| off | 45,205,500 | 3.22 | 32.0 | 7.3 | 1.49 |
| 128 | 27,495,050 | 16.88 | 54.2 | 29.0 | 4.27 |
| 256 | 28,316,400 | 16.08 | 53.9 | 28.8 | 7.05 |
| 512 | 29,947,400 | 11.77 | 53.2 | 28.2 | 3.47 |
| 1024 | 38,585,600 | 5.18 | 38.2 | 13.2 | 2.61 |

The 128-byte threshold saves about 3% more transport bytes than 256 while compressing additional small events. The 1,024-byte threshold leaves most asks raw. I chose 256 for this bandwidth-focused draft. An initial run with larger default zlib buffers grew RSS by about 38 MiB versus 7 MiB uncompressed at 70 sockets; the smaller windows and memLevel reduced compressed RSS growth to about 29 MiB.

| Larger transport-only test | Messages | Peak RSS MiB | RSS growth after GC, MiB | Server CPU ms / 1,000 | Burst p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 700 sockets, compression off | 316,000 | 43.9 | 3.7 | 5.39 | 29.22 |
| 700 sockets, compression on | 316,000 | 142.0 | 99.7 | 13.50 | 30.64 |

The 700-socket run represents 100 transport-only rooms and two repetitions. It excludes game state, persistence, live timers and real network delays. It is evidence about compression overhead, not evidence that production can support 100 active rooms. Heap, external-memory, CPU user/system and latency details are retained in the JSON files. Draft CI repeats the game replay and a 70-socket transport comparison on Linux / Node 24 and uploads its measurements.

## Reproduce

Use Node 24 or newer. Install with `npm ci` in `backend` and `frontend`. No Supabase project, secrets or production services are needed. Run from the repository root with live save variables unset:

```bash
task_base_dir=$(mktemp -d)
task_replay_dir=$(mktemp -d)
git archive 2e6c5ff | tar -x -C "$task_base_dir"
ln -s "$PWD/backend/node_modules" "$task_base_dir/backend/node_modules"
ln -s "$PWD/frontend/node_modules" "$task_base_dir/frontend/node_modules"
_replay() {
  node --expose-gc e2e/bench/game-messages.cjs --root "$2" --protocol "$3" --compression "$4" --out "$task_replay_dir/$1.json" > "$task_replay_dir/$1.log" 2>&1
}
_replay base "$task_base_dir" delta-v1 off
_replay base-legacy "$task_base_dir" legacy off
_replay base-compressed "$task_base_dir" delta-v1 256
_replay head "$PWD" delta-v2 off
_replay head-compressed "$PWD" delta-v2 configured
_replay mixed "$PWD" delta-v2,delta-v1,legacy configured
_replay previous-v1 "$PWD" delta-v1 configured
_replay previous-legacy "$PWD" legacy configured
GAME_MESSAGE_REPLAY_DIR="$task_replay_dir" npm --prefix frontend test -- --runTestsByPath src/__tests__/gameReplayParity.test.ts --no-coverage
node --expose-gc e2e/bench/transport-replay.cjs --traffic "$task_replay_dir/head-traffic.json" --threshold 256 --rooms 10 --repeats 10 --out "$task_replay_dir/transport.json"
```

Use `--threshold off`, `128`, `512` or `1024` for the sweep and `--rooms 100 --repeats 2` for the larger comparison. The hook parity suite deliberately skips outside this explicit offline replay or its CI job. The replay runner refuses live database-pool settings and points all database calls at its local in-memory stand-in.

## Validation and follow-up

- Backend: 2,119 tests pass, including mixed protocols, private hands, spectator history, unequal connection baselines, full init, save-before-publish, failed saves and compressed/uncompressed clients. One unchanged room-creation test returned HTTP 501 once during an earlier full run; its focused rerun and the final full run passed.
- Frontend: 318 related tests pass, plus seven full recorded-hook parity tests with five head-format comparisons per recipient. Lint and production build pass. The local build used a font-response fixture to avoid fetching fonts.
- Soak checker: 80 unit tests pass. Offline six-browser soak passed: 63 moves, final score 8-0, four planned interruptions (freeze, cut, refusal and backend restart), zero moves lost at restart, 136.5 seconds.

Before any production rollout, the original chat and Vivek still need to confirm Render proxy negotiation from a real browser, repeat CPU/RSS/latency measurements on the actual Linux service under real game load and quiet/reconnect intervals, and run the repository’s long real-Supabase soak. Node/zlib memory behavior can differ across OS and runtime versions. The physical previous Android build was not launched here; its legacy/delta-v1 protocol paths were replayed.

Room, matchmaking and live-games socket compression is deferred: their traffic was not profiled by this game replay. Save timing, pool minimum/keepalive, observer sampling, transport A/B routing, CA setup and database relocation remain in the separate #112/#113 rollout. No production testing, settings, deployment or merge was performed here.

Compression options follow the [ws compression guidance](https://github.com/websockets/ws#websocket-compression), including its threshold/context-takeover condition and warning to test memory under concurrency.

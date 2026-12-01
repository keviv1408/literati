# Agent Hue

Hue uses `avatar-15` and the creature and voice key `agent-hue`. Her review route is `/avatar-preview?avatar=avatar-15&opponent=avatar-15`. Both seats use Hue there so a single ask plays her question and the target's recorded reply. Change the opponent picker to hear another cast member answer.

Play two successful asks in a row to see the two recoveries. Choose **Denied ask**, **Lobby greeting**, or **Unlock entrance** for the other performances. The unlock has a close-up entrance followed by a grab. Add `pace=table` to use the game's flight duration. The `view` query accepts the tutorial seat IDs. For Maya's ask, `maya` puts her at the near seat, `ana` at the far seat, `you` on the right and `raj` on the left.

## Collection

Agent Hue unlocks at 40 completed games. Her collection preview plays the greeting, and the first unlock plays the introduction once for the owner. To hear the two-player table exchange, choose Hue as the asker or opponent in the preview.

## Verification

From `frontend`, run `node --test test/agentHueMotion.mjs` for contact on both takes from four seat directions. The test measures the actual Three.js pad against the transformed DOM card edge through the return. The Jest suites cover interrupted transfers, the 282 English files and captions, all five ask patterns, target replies, batch speech and language fallback. The regular frontend build, lint and localization audit also cover this change.

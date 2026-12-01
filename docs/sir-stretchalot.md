# Sir Stretchalot

Open `/avatar-preview/sir-stretchalot` for the close-up. Two consecutive **Grab a card** taps play the solemn recovery and the wobble with a card correction. **Denial** plays silently. **Unlock entrance** plays Adam’s introduction and continues into the long grab.

**Play at the table** opens `/avatar-preview?avatar=avatar-16`. Choose an asker and opponent to hear both sides of an actual tutorial ask. The opponent supplies the give or denial. To check a different seat, set `viewFrom` to `lin`, `ana`, or `omar` to the query. Add `reach=short` for adjacent seats.

## Combined release

- Register `avatar-16` at **60 completed games** in the server reward catalog. Use the existing ownership, equipment, seat-conflict and backfill paths. Keep the ID out of the starter and random pools.
- Add Sir Stretchalot to the collection and the signed-in player's earned lobby choices. The portrait, platform and denial strip use the existing creature asset names. The lobby salute uses `sir-stretchalot-greeting.webp` (33 frames, 2.2 seconds). Play `playRewardVoice('sir-stretchalot', 'preview')` on a greeting tap.
- Open `/avatar-preview/sir-stretchalot?take=unlock` for the full introduction or reuse its unlock sequence from the fresh reward notice. Consume the existing unseen-reward acknowledgement once for the owner. A collection replay is explicit. The greeting has its own deep link at `?take=greeting`.
- Include `avatar-16` in the earned-avatar checks for creating and saving custom taunts. The table already gives a matching custom recording and its text priority over the delivered reply.
- The 282 English clips live under `frontend/public/sounds/table/en/sir-stretchalot/`. Keys in `en-sir-stretchalot.json` match the recording paths without the language prefix or extension. English asks and replies use the move ID. Batch speech and other locales follow the existing table rules.

The live transfer uses the table’s supplied motion duration and the viewer’s `PlayingCard`. The close-up and reveal use a 3.7 second grab. The phone checks in `e2e/tests/sir-stretchalot.spec.ts` cover planted hooves, corner attachment, framing, reduced motion and missing WebGL. Run them against a local frontend with `cd e2e && npx playwright test tests/sir-stretchalot.spec.ts`.

# Sir Stretchalot

Open `/avatar-preview/sir-stretchalot` for the close-up. Two consecutive **Grab a card** taps play the solemn recovery and the wobble with a card correction. **Denial** plays silently. **Unlock entrance** plays Adam’s introduction and continues into the long grab.

**Play at the table** opens `/avatar-preview?avatar=avatar-16`. Choose an asker and opponent to hear both sides of an actual tutorial ask. The opponent supplies the give or denial. To check a different seat, set `viewFrom` to `lin`, `ana`, or `omar` in the query. Add `reach=short` for adjacent seats.

## Collection

Sir Stretchalot unlocks at 60 completed games. Opening his collection preview plays the greeting. The first unlock plays Adam’s introduction once for the owner. The close-up also supports explicit replays at `?take=greeting` and `?take=unlock`.

The live transfer uses the table’s supplied motion duration and the viewer’s `PlayingCard`. The close-up and reveal use a 3.7 second grab. The phone checks in `e2e/tests/sir-stretchalot.spec.ts` cover planted hooves, corner attachment, framing, reduced motion and missing WebGL. Run them against a local frontend with `cd e2e && npx playwright test tests/sir-stretchalot.spec.ts`.

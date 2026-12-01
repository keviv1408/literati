# Two-player reward playtest

December 1, 2026. Two signed-in Chrome clients at 390 × 844 played on local Supabase. Hue equipped Museum of Small Disasters. Sir Stretchalot equipped One Square of Garden.

Both clients rendered the seven of spades with their own alternate art and both corner markings during each successful grab. Each receiver saw the shared back as the card flipped into their hand. Both clients started the following recordings and displayed the matching captions.

| Move | Recording on both clients | Caption on both clients |
| --- | --- | --- |
| 1 | `agent-hue/ask/3/7_s` | The seven of spades. Is it in your custody? |
| 1 | `sir-stretchalot/given/given_lines7` | Take it, pal. My jaw needs a rest. |
| 2 | `agent-hue/ask/2/4_s` | Can you confirm the location of the four of spades? |
| 2 | `sir-stretchalot/deny/denied_lines1` | I’ve checked the lot. Nothing. |
| 3 | `sir-stretchalot/ask/5/7_s` | Any sign of the seven of spades? I can see clear across the table. |
| 3 | `agent-hue/given/given_lines4` | It matched my skin. How did you see it? |
| 4 | `sir-stretchalot/ask/2/4_s` | Would ye pass the four of spades? My neck’s had a long day. |
| 4 | `agent-hue/deny/denied_lines6` | That pocket is a decoy. No card. |

The server kept the introductions pending through all four moves. On the results screen Hue’s owner saw her unlock line and Sir Stretchalot’s owner saw his.

The Playwright case is in [legendary-rewards.spec.ts](../../e2e/tests/legendary-rewards.spec.ts).

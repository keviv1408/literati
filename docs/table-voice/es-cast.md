# Spanish avatar voices

The catalog uses Latin American Spanish. The tutorial already asks “Maya, ¿tienes el seis de diamantes?”. Each character asks for the rank followed by the suit. The player sees the target’s name and hears a short question without it. The same picker line plays in the lobby and profile. [Spanish catalog commit](https://github.com/keviv1408/literati/commit/705abcd) · [Mexican IPN teaching notes on the French-suited deck, appendix A](https://www.escom.ipn.mx/docs/oferta/matDidacticoISC2009/PEstdstc/Apuntes_ProbEstadistica_o1.pdf)

| Avatar | Address | At the table |
| --- | --- | --- |
| Raccoon | tú | Checks the lost-and-found counter. A missing stamp turning up counts as a win. |
| Crab | usted | Calls the next lot on the dock. Also wants a commission on free cards. |
| Frog | tú | Has to give up the card it used as a pillow. |
| Octopus | usted | Hands back coats, cards and the occasional suction mark. |
| Toucan | tú | Takes callers live. Its mother keeps the line busy. |
| Elephant | tú | Grandpa just sorted the deck. Taking one card leaves a little gap. |
| Kangaroo | tú | Delivers by the hop and expects a signature. |
| Penguin | usted | Offers the menu when the requested card is sold out. |
| Spider | usted | Tailors silk. Eight sleeves cost extra. |
| Gecko | tú | Runs experiments from the ceiling. Gravity keeps winning. |
| Beetle | tú | Sets a personal lifting record with two crumbs. |
| Butterfly | tú | Gives up the card and keeps the drama. |

## Wording and delivery

The established deck names are *el as*, *la jota*, *la reina* and *el rey*. Each takes *de* plus the plural suit. Written numbers from *dos* to *diez* keep the spoken ranks explicit. Informal asks use a familiar card-table pattern such as *¿tienes…?*. [Go Fish instructions in Spanish](https://youngmathematicians.edc.org/wp-content/uploads/2021/04/YM_Inst_Go_Fish_SP.pdf) · [French deck terms](https://thejokerhouse.com/es/content/123-baraja-francesa)

The crab borrows the auctioneer’s count and form of address. The toucan borrows a broadcaster’s *al aire* and moves on to the next caller. *Ahorita* lets the frog promise a jump without waking up. *De yapa* is a seller’s little extra, which on this dock amounts to salt. [Auction in Querétaro](https://expansion.mx/expansion/vendido-a?_amp=true) · [Interview with a Culiacán radio host](https://cdn1.radionotas.com/2023/03/30/estefany-silva-la-mexicana-92-3-fm-soy-esa-culichi-amiga-que-acompana-a-los-oyentes/) · [ASALE on ahorita](https://www.asale.org/damer/ahorita/) · [ASALE on yapa](https://www.asale.org/damer/yapa)

The 12 English voice IDs come from the in-game preview rows in the [English credits](../avatar-voice-credits.csv). Synthesis used the Spanish language code `es`. Each [Spanish credit row](es-cast-credits.csv) records the exact input, voice, model, take status and actual `character-cost` returned for that request. [ElevenLabs language codes](https://elevenlabs.io/docs/overview/models)

## Preview and validation

The [40-second cast reel](es-cast-preview.mp3) plays the 12 picker lines in the order above. Each avatar also has 52 single-card questions, five gives and five denials. The 756 game MP3s total 15,003,312 bytes.

Spanish speech recognition recovered the requested rank and suit from all 624 questions. It also recovered the words in all 132 replies and picker lines after ignoring punctuation, capitalization and written accents. Ambiguous readings were checked individually against the full deck vocabulary. The final checks include 15 retakes. All 771 charged requests used 6,946 credits. The review used clip timing and speech recognition. Accent and comic delivery still need a listener’s judgment.

All 756 MP3s decoded to the same sample count as their local WAV masters at 24 kHz. Each MPEG audio frame was 64 kbps mono. Chrome played a frog asking for the ace of clubs and receiving it, and the six of spades and being turned down. Both player and spectator finished the ask and the octopus’s reply. All 12 previews played to completion in both the lobby and profile.

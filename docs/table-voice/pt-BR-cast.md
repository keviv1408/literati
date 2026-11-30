# Brazilian Portuguese avatar voices

The 12 avatars each have 52 questions, five gives, five denials and one lobby/profile line. Every question names one complete card. The speech bubble may add the target’s name. The playable cast reel follows the avatar picker order. [Cast preview](pt-BR-cast-preview.mp3) · [Recording credits](pt-BR-cast-credits.csv)

## Dialogue

The questions use the existing Brazilian tutorial’s rank-first phrasing, with *a dama* and *o ás*, *o dois*, *o valete* and *o rei*. The suit names are *espadas*, *copas*, *ouros* and *paus*. Copag’s examples use the same rank and suit order. ElevenLabs received the Portuguese language code `pt` and Brazilian scripts. The voice IDs come from the English credits. [Copag](https://wap.copag.com.br/regras/truco) · [ElevenLabs language codes](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-do-i-select-the-language-and-accent) · [English cast](../avatar-voice-credits.csv)

The crab brings a Caruaru market seller’s patter to a dockside auction. The toucan speaks directly to the listener like a Rio radio presenter. The kangaroo’s lines draw on delivery work in São Paulo, with a bag, doorbells and stairs. These settings guided vocabulary and timing. [Feira de Caruaru](https://www.conheca.caruaru.pe.gov.br/o-que-fazer/feira-de-caruaru) · [Rádio Nacional, Alô Rio](https://radios.ebc.com.br/alo-rio) · [São Paulo delivery vocabulary](https://al.sp.gov.br/repositorio/legislacao/lei/2025/lei-18105-12.03.2025.html)

| Avatar | Sample | English gloss |
| --- | --- | --- |
| Frog giving a card | Toma. Era meu travesseiro. | Here. That was my pillow. |
| Spider at the tailor shop | Eu cobro por manga. Aranha paga mais. | I charge by the sleeve. Spiders pay extra. |
| Kangaroo arriving | Cheguei! O elevador veio depois. | I’m here! The elevator came in second. |

## Verification

All 756 MP3s decoded to the same sample count as their WAV masters. Each 24 ms frame contained 192 bytes, giving 64 kbps CBR at 24 kHz, mono. The lowest waveform correlation with a master was 0.9889.

Local Portuguese transcription identified the expected rank and suit in all 624 questions. Whisper small matched 430 directly. Large-v3-turbo matched 187 more in isolation and the final seven in shuffled sequences with different neighboring cards. Every shipped take was checked by its audio digest. All 132 replies and previews were transcribed. Twelve had wording differences across recognizers, including *tá/está*, *pra/para* and the crab’s *dou-lhe uma*. Regional accent and comic timing still need a native listener’s judgment.

Chrome played the six of diamonds being given and the six of clubs being denied for both player and spectator. Both games showed the matching Portuguese question and reply. The game uses the same stock-dialogue catalog in both views. [Avatar dialogue](../../frontend/src/locales/pt-BR-avatar-voices.json)

ElevenLabs charged **6,608 credits** across 790 takes, including 34 retakes. The ledger records the provider’s `character-cost` response header for every charged request.

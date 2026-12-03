# Literati table-voice recording scripts

The original English set is recorded with Amuro (Cute & Mature) on Eleven v4 Turbo. Each clip is a separate file under `frontend/public/sounds/table/en/amuro`. The French, Spanish and Brazilian Portuguese TXT files preserve the original planning scripts. The released casts are documented below. Each TXT file contains the exact synthesis input in recording order. The TSV matches every line to a language and a clip ID, such as `ja/ask/12_c` when the language and ID are combined. Its `speech` column contains the intended words and `tts_input` includes the delivery tag. Use an audio-tag-capable model such as Eleven v4 Turbo for the happy denials.

## What to record

- Each language has 52 complete, natural single-card questions. Across the three deck variants, all 13 ranks appear. The rank and suit are part of the same recording.
- All cards share nine happy denial replies. The English script also has nine success replies under `given/given_lines0.mp3` through `given/given_lines8.mp3`.

## English games

The lobby and profile avatar pickers share 12 spoken character introductions. The captions live in `frontend/src/locales/en-avatar-intros.json`, and each classic voice folder contains its own `intro.mp3`. The `intro` rows in the [English recording credits](../avatar-voice-credits.csv) include the full ElevenLabs input with emotion tags.

The game ships 52 card questions for each avatar. The raccoon uses Amuro’s original “Can I have the…” recordings. The other 11 avatars use the quick asks in `frontend/src/locales/en-avatar-asks.json`. The exact text, voice ID and ElevenLabs credits for each take are in `docs/avatar-voice-credits.csv`. On a single-card ask, the asker speaks the card question and the target speaks the give or denial shown in its bubble. The game loads 64 kbps mono MP3s from `frontend/public/sounds/table/en`. The game’s volume and mute controls apply to both.

Each avatar has three more recorded English patterns for every card, listed in `frontend/src/locales/en-avatar-ask-variants.json`. The [recording ledger](en-ask-variant-credits.csv) lists the spoken text, voice, account, credits, and selected take. The 24 kHz, 64 kbps mono MP3s sit beside the original ask folder, for example `amuro/ask-2/1_s.mp3` for the raccoon's second new ace of spades line. The web and Android builds index the available recordings. Each player hears the line shown on screen.

For a multi-card request, play the existing success or denial effect for each attempted card. The question and replies appear as text. The original request size determines the audio through the last card. Declarations play their existing success or failure effect.

## Japanese games

Each of the 12 avatars has 52 card questions, five gives, five denials and one lobby or profile preview under `frontend/public/sounds/table/ja/<creature>`. The MP3s use 64 kbps constant bitrate, mono, at 24 kHz. The raccoon uses the `raccoon` folder. The Japanese ask and reply catalogs match the recordings. In a single-card question, the bubble can name the target while the voice speaks only the card request.

## Spanish games

The [Spanish cast](es-cast.md) has 52 questions, five gives, five denials and one picker line per avatar. The [Spanish recording ledger](es-cast-credits.csv) lists the shipped dialogue and retakes. The original single-voice planning script is in `es.txt`.

## French games

The [French cast](fr-cast.md) has 52 card questions, five gives, five denials and one preview per avatar. The lobby and profile share the preview. The French dialogue, card names and ask patterns live in `frontend/src/locales/fr-avatar-voices.json`. The MP3s live in `frontend/public/sounds/table/fr/<creature>`. The French recordings use the English cast IDs and ElevenLabs language code `fr`. The per-take ledger includes pronunciation inputs, selected performances and actual credits. [French recording credits](../fr-avatar-voice-credits.csv)

## Brazilian Portuguese games

The [Brazilian Portuguese cast](pt-BR-cast.md) uses 756 MP3s under `frontend/public/sounds/table/pt-BR`. The original single-voice planning script is in `pt-BR.txt`. [Play the cast preview](pt-BR-cast-preview.mp3) · [Per-take credits](pt-BR-cast-credits.csv)

## Following a turn in the logs

Filter Render logs for `[table-voice]` and the room code. Each accepted `ask-result` includes a UTC timestamp, event ID, asker and target IDs and display names, card, outcome and bot speed.

In the browser console, enable debug messages and filter for the same event ID. The player logs the requested clips, their scheduled delays and durations, and the last server ask and visible phase when each clip ends.

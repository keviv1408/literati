# Literati table-voice recording scripts

The English set is recorded with Amuro (Cute & Mature) on Eleven v4 Turbo. Each clip is a separate file under `frontend/public/sounds/table/en/amuro`. Japanese is prepared for a later recording session. Spanish, Brazilian Portuguese and French use the same recording list with local wording. Each TXT file contains the exact synthesis input in recording order. The TSV matches every line to a language and a clip ID, such as `ja/ask/12_c` when the language and ID are combined. Its `speech` column contains the intended words and `tts_input` includes the delivery tag. Use an audio-tag-capable model such as Eleven v4 Turbo for the happy denials.

## What to record

- Each language has 52 complete, natural single-card questions. Across the three deck variants, all 13 ranks appear. The rank and suit are part of the same recording.
- All cards share nine happy denial replies. The English script also has nine success replies under `given/given_lines0.wav` through `given/given_lines8.wav`. Bot lead-ins appear in the bubble only.

## English games

The lobby prepares cross-team introductions in the background. Players can start the game while recordings are still being made. Each introduction is an individual MP3 of a complete phrase such as “Maya asks Ana”. A six-player game has 18 possible introductions and an eight-player game has 32. The server reuses cached phrases across lobbies. A fully cached roster needs no synthesis. A new Render instance can start with an empty cache.

The lobby gives pending recordings up to 30 seconds. The backend reads `ELEVENLABS_API_KEY`. English clients fetch the room’s prepared introductions together in one private download and reuse them for that roster. If an introduction is still missing at the deal, the player hears the recorded question on its own. Table speech follows the game’s mute and volume controls.

## Playback

For an English single-card ask, play the introduction followed by the complete card question. For example, Amuro says “Maya asks Ana” in a single recording, followed by the prerecorded “Can I have the two of diamonds?”

After the question, Amuro speaks the success or denial reply shown in the bubble. Each reply is a prerecorded WAV. Games in other languages use the existing sound effects.

For a multi-card request, play the existing success or denial effect for each attempted card. The question and replies appear as text. The original request size determines the audio through the last card. Declarations play their existing success or failure effect.

## Following a turn in the logs

Filter Render logs for `[table-voice]` and the room code. The lobby logs the exact input on each `tts-request` and the saved MP3 size in bytes on `tts-saved`. Cached phrases appear under `cache-hit`. Each accepted `ask-result` includes a UTC timestamp, event ID, asker and target IDs and display names, card, outcome and bot speed.

In the browser console, enable debug messages and filter for the same event ID. The player logs the requested clips, their scheduled delays and durations, and the last server ask and visible phase when each clip ends. Prerecorded clip IDs match the exact English lines in `recordings.tsv`.

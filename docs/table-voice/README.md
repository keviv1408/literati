# Literati table-voice recording scripts

The English set is recorded with Amuro (Cute & Mature) on Eleven v4 Turbo. Each clip is a separate file under `frontend/public/sounds/table/en/amuro`. Japanese is prepared for a later recording session. Spanish, Brazilian Portuguese and French use the same recording list with local wording. Each TXT file contains the exact synthesis input in recording order. The TSV matches every line to a language and a clip ID, such as `ja/ask/12_c` when the language and ID are combined. Its `speech` column contains the intended words and `tts_input` includes the delivery tag. Use an audio-tag-capable model such as Eleven v4 Turbo for the happy denials.

## What to record

- Each language has 52 complete, natural single-card questions. Across the three deck variants, all 13 ranks appear. The rank and suit are part of the same recording.
- All cards share the nine happy denial replies from the game. A tenth reply suggests another player. Its fixed wording has one or two clips, depending on where the name falls in that language. For that reply, play the available `before-name` clip, the suggested player's name, then the available `after-name` clip.
- There are 12 short bot lead-ins. Play one only when the game shows it.

## English games

The lobby prepares English audio once teams and bot seats are final. It sends one Amuro request for missing names and cross-team introductions, uses the character timings to cut the recording into clips, and saves those clips in the game server’s local cache. A six-player game has 18 possible introductions and an eight-player game has 32. Standalone names are used in denials. A fully cached roster needs no synthesis. A new Render instance can start with an empty cache.

The backend reads `ELEVENLABS_API_KEY`. An English player downloads their table’s prepared name audio on game entry. Single-card turns play automatically through the game’s audio and mute controls. Missing introductions fall back to the recorded question.

## Playback

For an English single-card ask, play the introduction, the optional bot lead-in, then the complete card question. For example, Amuro says “Maya asks Ana” in a single recording, followed by the prerecorded “Can I have the two of diamonds?”

Single-card denials use the prerecorded reply. If the reply suggests another player, it uses that player's name as a separate clip, prepared with the lobby recordings.

For a multi-card request, play the existing success or denial effect for each attempted card. The question and replies appear as text. The original request size determines the audio through the last card. Given-card replies and declarations are outside this recording set.

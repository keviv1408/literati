import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { englishAskParts } from '@/lib/tableSpeech';
import { tableSpeechClip } from '@/lib/tableVoice';
import hueCaptions from '@/locales/en-agent-hue.json';
import alternateAsks from '@/locales/en-avatar-ask-variants.json';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AVATAR_VOICES } from '../../test/avatarVoices';
import { getAvatarCreature } from '@/utils/avatar';

jest.mock('@/lib/en-ask-recordings.json', () => ({
  'amuro/12_c': [1, 2, 3],
  'octopus/12_c': [3],
}));

const seat = document.createElement('div');
const ask: Extract<AskSpeechBubbleState, { variant: 'ask' }> = {
  variant: 'ask', seat, text: '', targetName: 'Leo', cards: ['12_c'],
};

it.each([['1_s', 'an'], ['8_c', 'an'], ['6_d', 'a']])('uses the spoken article for the crab asking for %s', (card, article) => {
  expect(englishAskParts({ ...ask, cards: [card] }, 'crab')).toEqual([`Leo, do I hear ${article} `, '?']);
});

it('keeps the original wording for the raccoon and for multi-card asks', () => {
  expect(englishAskParts(ask, 'raccoon')).toBeUndefined();
  expect(englishAskParts({ ...ask, cards: ['1_h', '2_h'] }, 'frog')).toBeUndefined();
});

it.each([
  [0, 'ask', undefined],
  [1, 'ask-1', ['Leo, psst. Sitting on the ', '?']],
  [2, 'ask-2', ['Leo, can I borrow the ', '? Forever?']],
  [3, 'ask-3', ['Leo, slide me the ', '. Act casual.']],
] as const)('matches the English bubble to its recording for choice %i', (seed, folder, parts) => {
  const bubble = { ...ask, askPatternSeed: seed };
  const asker = { avatarId: 'avatar-1', displayName: 'Mina' };
  expect(englishAskParts(bubble, 'raccoon')).toEqual(parts);
  expect(tableSpeechClip(bubble, 'en', asker)).toBe(`amuro/${folder}/12_c`);
  expect(tableSpeechClip(bubble, 'en')).toBe('amuro/ask/12_c');
  expect(tableSpeechClip(bubble, 'ja', asker)).toBe('raccoon/ask/12_c');
});

it('selects only released recordings for the requested card and avatar', () => {
  const bubble = { ...ask, askPatternSeed: 5, leadIn: 'Pretty sure' };
  const asker = { avatarId: 'avatar-4', displayName: 'Mina' };
  expect(englishAskParts(bubble, 'octopus')).toEqual(['Pretty sure. Leo, I’ll take the ', '. Left hand, please.']);
  expect(tableSpeechClip(bubble, 'en', asker)).toBe('octopus/ask-3/12_c');
  const other = { ...bubble, cards: ['12_h'] };
  expect(englishAskParts(other, 'octopus')).toEqual(['Pretty sure. Leo, may I take your ', '?']);
  expect(tableSpeechClip(other, 'en', asker)).toBe('octopus/ask/12_h');
});

it.each(AVATAR_VOICES)('uses %s (%s) for every card question', (avatarId, creature, folder) => {
  const asker = { avatarId, displayName: 'Mina' };
  expect(getAvatarCreature(avatarId, asker.displayName)).toBe(creature);
  for (const suit of ['c', 'd', 'h', 's']) {
    for (let rank = 1; rank <= 13; rank++) {
      const card = `${rank}_${suit}`;
      const clip = `${folder}/ask/${card}`;
      expect(tableSpeechClip({ ...ask, cards: [card] }, 'en', asker)).toBe(clip);
      for (const language of ['ja', 'es', 'fr', 'pt-BR'] as const) {
        const localized = tableSpeechClip({ ...ask, cards: [card] }, language, asker);
        expect(localized).toBe(`${creature}/ask/${card}`);
        expect(existsSync(path.join(process.cwd(), 'public/sounds/table', language, localized + '.mp3'))).toBe(true);
      }
      expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.mp3'))).toBe(true);
    }
  }
});

it.each(AVATAR_VOICES)('ships all three alternate English asks for %s (%s)', (_avatarId, creature, folder) => {
  const recordings = jest.requireActual<Record<string, number[]>>('@/lib/en-ask-recordings.json');
  expect(alternateAsks[creature]).toHaveLength(3);
  for (const template of alternateAsks[creature]) expect(template.match(/\{card\}/gi)).toHaveLength(1);
  for (const suit of ['c', 'd', 'h', 's']) {
    for (let rank = 1; rank <= 13; rank++) {
      const card = `${rank}_${suit}`;
      expect(recordings[`${folder}/${card}`]).toEqual([1, 2, 3]);
      for (const variant of [1, 2, 3]) {
        const file = path.join(process.cwd(), 'public/sounds/table/en', folder, `ask-${variant}`, card + '.mp3');
        expect(existsSync(file)).toBe(true);
      }
    }
  }
});

it.each(['Ziggy', 'Mochi', 'Nova', 'Tango', 'Pebble', 'Echo', 'Jinx', 'Vega', 'Kalven Legacy'])('matches the visible avatar for legacy name %s', displayName => {
  const creature = getAvatarCreature(null, displayName);
  const folder = creature === 'raccoon' ? 'amuro' : creature;
  expect(tableSpeechClip(ask, 'en', { avatarId: null, displayName })).toBe(`${folder}/ask/12_c`);
});

it('speaks only the card question when the bubble includes a bot lead-in', () => {
  expect(tableSpeechClip({ ...ask, leadInKey: 'asks.leadIns.pretty_sure', leadIn: "I'm pretty sure." }, 'en')).toBe('amuro/ask/12_c');
});

it('keeps batch asks silent', () => {
  expect(tableSpeechClip({ ...ask, cards: ['1_d', '11_d'] }, 'en')).toBeUndefined();
});

it.each(['given', 'denied'] as const)('keeps %s replies silent for batch requests', variant => {
  const reply = { variant, text: '', seat, replyClip: 'octopus/given/given_lines0' };
  expect(tableSpeechClip({ ...reply, replyCard: '11_d' }, 'en')).toBeUndefined();
  expect(tableSpeechClip({ ...reply, replyCard: '11_d' }, 'pt-BR')).toBeUndefined();
  expect(tableSpeechClip({ ...reply, replyClip: undefined }, 'en')).toBeUndefined();
});

it('plays the recording chosen with the visible reply', () => {
  const replyClip = 'octopus/deny/denied_lines4';
  expect(tableSpeechClip({ variant: 'denied', seat, text: '', replyClip }, 'en')).toBe(replyClip);
});

it.each([
  ['avatar-13', 'sly'],
  ['avatar-14', 'mango'],
])('selects all five English patterns for %s from the shared move ID', (avatarId, creature) => {
  const speaker = { avatarId, displayName: 'Owner' };
  const bubble = { ...ask, cards: ['1_s'] };
  expect(tableSpeechClip(bubble, 'en', speaker)).toBe(`${creature}/ask/1/1_s`);
  for (const language of ['fr', 'ja', 'pt-BR', 'es'] as const) {
    expect(tableSpeechClip(bubble, language, speaker)).toBeUndefined();
  }
  const clips = new Set<string>();
  for (const voiceEventId of ['a', 'b', 'c', 'd', 'e']) {
    const move = { ...bubble, voiceEventId };
    const clip = tableSpeechClip(move, 'en', speaker)!;
    expect(tableSpeechClip(move, 'en', speaker)).toBe(clip);
    expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.mp3'))).toBe(true);
    clips.add(clip);
  }
  expect(clips.size).toBe(5);
});

it('ships the caption and recording for every Agent Hue cue', () => {
  const speaker = { avatarId: 'avatar-15', displayName: 'Agent Hue' };
  const clips = new Set(['agent-hue/preview', 'agent-hue/unlock']);
  for (const suit of ['c', 'd', 'h', 's']) {
    for (let rank = 1; rank <= 13; rank++) {
      for (const voiceEventId of ['a', 'b', 'c', 'd', 'e']) {
        const bubble = { ...ask, voiceEventId, cards: [rank + '_' + suit] };
        clips.add(tableSpeechClip(bubble, 'en', speaker)!);
      }
    }
  }
  for (let index = 0; index < 10; index++) {
    clips.add('agent-hue/given/given_lines' + index);
    clips.add('agent-hue/deny/denied_lines' + index);
  }
  expect(clips.size).toBe(282);
  expect(new Set(Object.keys(hueCaptions))).toEqual(clips);
  for (const clip of clips) expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.mp3'))).toBe(true);
  for (const language of ['fr', 'ja', 'pt-BR', 'es'] as const) expect(tableSpeechClip(ask, language, speaker)).toBeUndefined();
  expect(tableSpeechClip({ ...ask, cards: ['7_d', '1_d'] }, 'en', speaker)).toBeUndefined();
});

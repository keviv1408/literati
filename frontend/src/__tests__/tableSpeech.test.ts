import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { tableSpeechParts } from '@/lib/tableSpeech';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AVATAR_VOICES } from '../../test/avatarVoices';
import { getAvatarCreature } from '@/utils/avatar';

const seat = document.createElement('div');
const ask: Extract<AskSpeechBubbleState, { variant: 'ask' }> = {
  variant: 'ask', seat, text: '', askerName: 'Mina', targetName: 'Leo', cards: ['12_c'],
};

it.each(AVATAR_VOICES)('uses %s (%s) for every card question', (avatarId, creature, folder) => {
  const asker = { avatarId, displayName: 'Mina' };
  expect(getAvatarCreature(avatarId, asker.displayName)).toBe(creature);
  for (const suit of ['c', 'd', 'h', 's']) {
    for (let rank = 1; rank <= 13; rank++) {
      const card = `${rank}_${suit}`;
      const clip = `${folder}/ask/${card}`;
      expect(tableSpeechParts({ ...ask, cards: [card] }, 'en', asker)).toEqual([
        { asker: 'Mina', target: 'Leo' }, clip,
      ]);
      expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.wav'))).toBe(true);
    }
  }
});

it.each(['Ziggy', 'Mochi', 'Nova', 'Tango', 'Pebble', 'Echo', 'Jinx', 'Vega', 'Kalven Legacy'])('matches the visible avatar for legacy name %s', displayName => {
  const creature = getAvatarCreature(null, displayName);
  const folder = creature === 'raccoon' ? 'amuro' : creature;
  expect(tableSpeechParts(ask, 'en', { avatarId: null, displayName })).toEqual([
    { asker: 'Mina', target: 'Leo' }, `${folder}/ask/12_c`,
  ]);
});

it('speaks only the names and card question when the bubble includes a bot lead-in', () => {
  expect(tableSpeechParts({ ...ask, leadInKey: 'asks.leadIns.pretty_sure', leadIn: "I'm pretty sure." }, 'en')).toEqual([
    { asker: 'Mina', target: 'Leo' }, 'amuro/ask/12_c',
  ]);
});

it('can play a question even if only one name is available', () => {
  expect(tableSpeechParts({ ...ask, askerName: undefined }, 'en')).toEqual(['amuro/ask/12_c']);
  expect(tableSpeechParts({ ...ask, targetName: undefined }, 'en')).toEqual(['amuro/ask/12_c']);
});

it('keeps other locales and batch asks silent', () => {
  expect(tableSpeechParts(ask, 'ja')).toEqual([]);
  expect(tableSpeechParts({ ...ask, cards: ['1_d', '11_d'] }, 'en')).toEqual([]);
});

it.each(['given', 'denied'] as const)('keeps %s replies silent for batch requests and other locales', variant => {
  const reply = { variant, text: '', seat, replyClip: 'octopus/given/given_lines0' };
  expect(tableSpeechParts({ ...reply, replyCard: '11_d' }, 'en')).toEqual([]);
  expect(tableSpeechParts(reply, 'ja')).toEqual([]);
  expect(tableSpeechParts({ ...reply, replyClip: undefined }, 'en')).toEqual([]);
});

it('plays the recording chosen with the visible reply', () => {
  const replyClip = 'octopus/deny/denied_lines4';
  expect(tableSpeechParts({ variant: 'denied', seat, text: '', replyClip }, 'en')).toEqual([replyClip]);
});

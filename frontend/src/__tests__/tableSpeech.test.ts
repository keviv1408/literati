import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { englishAskParts, tableSpeechClip } from '@/lib/tableSpeech';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AVATAR_VOICES } from '../../test/avatarVoices';
import { getAvatarCreature } from '@/utils/avatar';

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

it.each(AVATAR_VOICES)('uses %s (%s) for every card question', (avatarId, creature, folder) => {
  const asker = { avatarId, displayName: 'Mina' };
  expect(getAvatarCreature(avatarId, asker.displayName)).toBe(creature);
  for (const suit of ['c', 'd', 'h', 's']) {
    for (let rank = 1; rank <= 13; rank++) {
      const card = `${rank}_${suit}`;
      const clip = `${folder}/ask/${card}`;
      expect(tableSpeechClip({ ...ask, cards: [card] }, 'en', asker)).toBe(clip);
      for (const language of ['ja', 'es', 'fr'] as const) {
        const localized = tableSpeechClip({ ...ask, cards: [card] }, language, asker);
        expect(localized).toBe(`${creature}/ask/${card}`);
        expect(existsSync(path.join(process.cwd(), 'public/sounds/table', language, localized + '.mp3'))).toBe(true);
      }
      expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.mp3'))).toBe(true);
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

it('keeps other locales and batch asks silent', () => {
  expect(tableSpeechClip(ask, 'pt-BR')).toBeUndefined();
  expect(tableSpeechClip({ ...ask, cards: ['1_d', '11_d'] }, 'en')).toBeUndefined();
});

it.each(['given', 'denied'] as const)('keeps %s replies silent for batch requests and other locales', variant => {
  const reply = { variant, text: '', seat, replyClip: 'octopus/given/given_lines0' };
  expect(tableSpeechClip({ ...reply, replyCard: '11_d' }, 'en')).toBeUndefined();
  expect(tableSpeechClip(reply, 'pt-BR')).toBeUndefined();
  expect(tableSpeechClip({ ...reply, replyClip: undefined }, 'en')).toBeUndefined();
});

it('plays the recording chosen with the visible reply', () => {
  const replyClip = 'octopus/deny/denied_lines4';
  expect(tableSpeechClip({ variant: 'denied', seat, text: '', replyClip }, 'en')).toBe(replyClip);
});

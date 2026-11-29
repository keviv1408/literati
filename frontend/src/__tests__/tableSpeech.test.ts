import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { tableSpeechParts } from '@/lib/tableSpeech';

const seat = document.createElement('div');
const ask: Extract<AskSpeechBubbleState, { variant: 'ask' }> = {
  variant: 'ask', seat, text: '', askerName: 'Mina', targetName: 'Leo', cards: ['12_c'],
};

it('announces who asks whom, the optional lead-in and the complete question', () => {
  expect(tableSpeechParts({ ...ask, leadInKey: 'asks.leadIns.pretty_sure' }, 'en')).toEqual([
    { asker: 'Mina', target: 'Leo' }, 'lead-in/pretty_sure', 'ask/12_c',
  ]);
});

it('can play a question even if only one name is available', () => {
  expect(tableSpeechParts({ ...ask, askerName: undefined }, 'en')).toEqual([{ name: 'Leo' }, 'ask/12_c']);
  expect(tableSpeechParts({ ...ask, targetName: undefined }, 'en')).toEqual([{ name: 'Mina' }, 'role/asks', 'ask/12_c']);
});

it('keeps other locales, batch asks and their individual replies silent', () => {
  expect(tableSpeechParts(ask, 'ja')).toEqual([]);
  expect(tableSpeechParts({ ...ask, cards: ['1_d', '11_d'] }, 'en')).toEqual([]);
  expect(tableSpeechParts({ variant: 'denied', text: '', seat, replyName: 'Max', replyCard: '11_d' }, 'en')).toEqual([]);
  expect(tableSpeechParts({ variant: 'given', text: '', seat }, 'en')).toEqual([]);
});

it('matches the visible denial and handles a reply that suggests another player', () => {
  expect(tableSpeechParts({ variant: 'denied', seat, text: '', replyKey: 'asks.reactions.denied_lines4' }, 'en'))
    .toEqual(['deny/denied_lines4']);
  expect(tableSpeechParts({ variant: 'denied', seat, text: '', replyName: 'Mina' }, 'en'))
    .toEqual(['deny/other-player-before-name', { name: 'Mina' }, 'deny/other-player-after-name']);
});

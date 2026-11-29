import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { tableSpeechParts } from '@/lib/tableSpeech';

const seat = document.createElement('div');
const ask: Extract<AskSpeechBubbleState, { variant: 'ask' }> = {
  variant: 'ask', seat, text: '', askerName: 'Mina', targetName: 'Leo', cards: ['12_c'],
};

it('speaks only the names and card question when the bubble includes a bot lead-in', () => {
  expect(tableSpeechParts({ ...ask, leadInKey: 'asks.leadIns.pretty_sure', leadIn: "I'm pretty sure." }, 'en')).toEqual([
    { asker: 'Mina', target: 'Leo' }, 'ask/12_c',
  ]);
});

it('can play a question even if only one name is available', () => {
  expect(tableSpeechParts({ ...ask, askerName: undefined }, 'en')).toEqual(['ask/12_c']);
  expect(tableSpeechParts({ ...ask, targetName: undefined }, 'en')).toEqual(['ask/12_c']);
});

it('keeps other locales and batch asks silent', () => {
  expect(tableSpeechParts(ask, 'ja')).toEqual([]);
  expect(tableSpeechParts({ ...ask, cards: ['1_d', '11_d'] }, 'en')).toEqual([]);
});

it.each(['given', 'denied'] as const)('keeps %s replies silent for batch requests and other locales', variant => {
  const reply = { variant, text: '', seat, replyKey: 'asks.reactions.' + variant + '_lines0' };
  expect(tableSpeechParts({ ...reply, replyCard: '11_d' }, 'en')).toEqual([]);
  expect(tableSpeechParts(reply, 'ja')).toEqual([]);
  expect(tableSpeechParts({ ...reply, replyKey: undefined }, 'en')).toEqual([]);
});

it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])('matches visible given-card reply %i', index => {
  const line = 'given_lines' + index;
  expect(tableSpeechParts({ variant: 'given', seat, text: '', replyKey: 'asks.reactions.' + line }, 'en'))
    .toEqual(['given/' + line]);
});

it('matches the visible denial', () => {
  expect(tableSpeechParts({ variant: 'denied', seat, text: '', replyKey: 'asks.reactions.denied_lines4' }, 'en'))
    .toEqual(['deny/denied_lines4']);
});

import { existsSync } from 'node:fs';
import path from 'node:path';
import { legendaryCaption, tableSpeechClip } from '@/lib/tableVoice';
import words from '@/locales/en-sir-stretchalot.json';
import { AVATAR_IDS } from '@/utils/avatar';

const speaker = { avatarId: 'avatar-16', displayName: 'Sir Stretchalot' };

it('resolves the five recorded asks for every rank and suit from the shared move ID', () => {
  expect(AVATAR_IDS).not.toContain(speaker.avatarId);
  expect(Object.keys(words)).toHaveLength(282);
  const seat = document.createElement('div');
  for (const suit of ['s', 'h', 'd', 'c']) {
    for (let rank = 1; rank <= 13; rank++) {
      const card = rank + '_' + suit;
      const keys = new Set<string>();
      for (const voiceEventId of ['a', 'b', 'c', 'd', 'e']) {
        const ask = { variant: 'ask' as const, text: '', seat, cards: [card], voiceEventId };
        const clip = tableSpeechClip(ask, 'en', speaker)!;
        keys.add(clip);
        expect(legendaryCaption(clip)).toBeTruthy();
        expect(tableSpeechClip(ask, 'ja', speaker)).toBeUndefined();
      }
      expect(keys).toEqual(new Set([1, 2, 3, 4, 5].map((i) => 'sir-stretchalot/ask/' + i + '/' + card)));
    }
  }
  for (const key of Object.keys(words)) {
    expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', key + '.mp3'))).toBe(true);
  }
});

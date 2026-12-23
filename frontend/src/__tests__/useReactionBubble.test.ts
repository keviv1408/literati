/**
 * @jest-environment jsdom
 */
import * as avatar from '@/utils/avatar';
import { i18n } from '@/lib/i18n';
import { act, renderHook } from '@testing-library/react';
import { NO_SAFETY_STEPS, useSafety } from '@/contexts/SafetyContext';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import type { AskResultPayload, DeclarationResultPayload, GamePlayer } from '@/types/game';
import hueCaptions from '@/locales/en-agent-hue.json';
import { legendaryCaption } from '@/lib/tableVoice';
import replies from '@/locales/en-avatar-replies.json';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AVATAR_VOICES } from '../../test/avatarVoices';

jest.mock('@/contexts/SafetyContext', () => {
  const actual = jest.requireActual('@/contexts/SafetyContext');
  return { ...actual, useSafety: jest.fn(() => actual.NO_SAFETY_STEPS) };
});

function mountSeat(playerId: string, rect: Partial<DOMRect>) {
  const el = document.createElement('div');
  el.setAttribute('data-player-id', playerId);
  el.getBoundingClientRect = () =>
    ({ top: 0, left: 0, width: 100, height: 60, bottom: 60, right: 100, ...rect }) as DOMRect;
  document.querySelector('.game-table-space')!.appendChild(el);
  return el;
}

const deniedAsk: AskResultPayload = {
  type: 'ask_result',
  askerId: 'a',
  targetId: 't',
  cardId: 'AS',
  success: false,
  newTurnPlayerId: 't',
  lastMove: '',
};

const correctDeclare: DeclarationResultPayload = {
  type: 'declaration_result',
  declarerId: 'd',
  halfSuitId: 'high_spades',
  correct: true,
  winningTeam: 1,
  newTurnPlayerId: 'd',
  assignment: {},
  lastMove: '',
};

describe('useReactionBubble', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '<div class="game-table-space"></div>';
  });
  afterEach(() => jest.useRealTimers());

  it.each([[6000, 2400], [8000, 3200], [10000, 4000]])('paces the denial at room speed %i', (speed, duration) => {
    mountSeat('t', { top: 700, bottom: 760 });
    const { result } = renderHook(() => useReactionBubble(deniedAsk, null, [], speed));
    expect(result.current).toBeNull();

    act(() => jest.advanceTimersByTime(0));
    expect(result.current?.variant).toBe('denied');
    expect(result.current?.seat.dataset.playerId).toBe('t');

    act(() => jest.advanceTimersByTime(duration - 1));
    expect(result.current?.variant).toBe('denied');
    act(() => jest.advanceTimersByTime(1));
    expect(result.current).toBeNull();
  });

  it('switches the visible reply to Japanese without restarting its timer', async () => {
    mountSeat('t', {});
    const { result } = renderHook(() => useReactionBubble(deniedAsk, null, []));
    act(() => jest.advanceTimersByTime(750));
    const seat = result.current?.seat;
    expect(result.current?.text).toMatch(/[A-Za-z]/);
    try {
      await act(async () => { await i18n.changeLanguage('ja'); });
      expect(result.current?.text).toMatch(/[ぁ-んァ-ヶ一-龯]/);
      expect(result.current?.seat).toBe(seat);
      act(() => jest.advanceTimersByTime(1650));
      expect(result.current).toBeNull();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('immediately retires a visible reply and cancels pending replies when a new ask arrives', () => {
    mountSeat('t', {});
    const { result, rerender } = renderHook(
      ({ ask }) => useReactionBubble(ask, null, []),
      { initialProps: { ask: deniedAsk } },
    );
    act(() => jest.advanceTimersByTime(0));
    expect(result.current?.variant).toBe('denied');
    const next = { ...deniedAsk, askerId: 't', targetId: 'a', success: true };
    rerender({ ask: next });
    expect(result.current).toBeNull();
    rerender({ ask: deniedAsk });
    rerender({ ask: next });
    act(() => jest.advanceTimersByTime(0));
    expect(result.current).toBeNull();
  });

  it('shows the reply at the giver for the same reading window as a denial', () => {
    const giver = mountSeat('t', {});
    const success = { ...deniedAsk, success: true };
    const { result } = renderHook(() => useReactionBubble(success, null, []));
    expect(result.current).toBeNull();
    act(() => jest.advanceTimersByTime(0));
    expect(result.current).toMatchObject({ seat: giver, variant: 'given', text: expect.any(String) });
    act(() => jest.advanceTimersByTime(2400));
    expect(result.current).toBeNull();
  });

  it.each([true, false])('matches all nine raccoon bubbles to their Amuro recordings (success=%s)', success => {
    mountSeat('t', {});
    const raccoon: GamePlayer = {
      playerId: 't', displayName: 'Jinx', teamId: 2, seatIndex: 0, avatarId: 'avatar-1',
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
    };
    const kind = success ? 'given' : 'denied';
    const folder = success ? 'given' : 'deny';
    const { result, rerender } = renderHook(
      ({ ask }) => useReactionBubble(ask, null, [raccoon]),
      { initialProps: { ask: { ...deniedAsk, success } } },
    );
    const seed = jest.spyOn(avatar, 'hashString');
    try {
      for (let index = 0; index < 9; index++) {
        seed.mockReturnValue(index);
        rerender({ ask: { ...deniedAsk, success } });
        act(() => jest.advanceTimersByTime(0));
        const key = kind + '_lines' + index;
        expect(result.current).toMatchObject({
          variant: kind, text: i18n.t('asks.reactions.' + key), replyClip: 'amuro/' + folder + '/' + key,
        });
      }
    } finally {
      seed.mockRestore();
    }
  });

  it.each([true, false])('uses the giraffe target’s recorded reply and caption (success=%s)', success => {
    mountSeat('t', {});
    const target: GamePlayer = {
      playerId: 't', displayName: 'Owner', avatarId: 'avatar-16', teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
    };
    const move = { ...deniedAsk, success, voiceEventId: 'same-event' };
    const { result } = renderHook(() => useReactionBubble(move, null, [target]));
    act(() => jest.advanceTimersByTime(0));
    const reply = result.current;
    if (reply?.variant !== (success ? 'given' : 'denied')) throw Error('Missing reply');
    expect(reply.replyClip).toMatch(success ? /sir-stretchalot\/given\/given_lines/ : /sir-stretchalot\/deny\/denied_lines/);
    expect(reply.text).toBe(legendaryCaption(reply.replyClip!));
  });

  it.each(AVATAR_VOICES)('matches every %s (%s) reply to its text and recording', (avatarId, creature, folder) => {
    mountSeat('t', {});
    const target: GamePlayer = {
      playerId: 't', displayName: 'Jinx', avatarId, teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: true, isGuest: false, isCurrentTurn: false,
    };
    const { result, rerender } = renderHook(
      ({ ask }) => useReactionBubble(ask, null, [target]),
      { initialProps: { ask: deniedAsk } },
    );
    const seed = jest.spyOn(avatar, 'hashString');
    try {
      for (const success of [true, false]) {
        const kind = success ? 'given' : 'denied';
        const count = creature === 'raccoon' ? 9 : 5;
        if (creature !== 'raccoon') expect(replies[creature][kind]).toHaveLength(count);
        for (let index = 0; index < count * 2; index++) {
          seed.mockReturnValue(index);
          rerender({ ask: { ...deniedAsk, success } });
          act(() => jest.advanceTimersByTime(0));
          const key = `${kind}_lines${index % count}`;
          const text = creature === 'raccoon' ? i18n.t('asks.reactions.' + key) : replies[creature][kind][index % count];
          const clip = `${folder}/${success ? 'given' : 'deny'}/${key}`;
          expect(result.current).toMatchObject({ text, replyClip: clip, variant: kind });
          expect(existsSync(path.join(process.cwd(), 'public/sounds/table/en', clip + '.mp3'))).toBe(true);
        }
      }
    } finally {
      seed.mockRestore();
    }
  });

  it('keeps the named opponent quip for French batch asks and a stock reply for English', async () => {
    mountSeat('t', {});
    const ask = { ...deniedAsk, cardId: '9_s', batchCardIds: ['9_s', '10_s'] };
    const asker: GamePlayer = {
      playerId: 'a', displayName: 'Asker', teamId: 1, seatIndex: 0, avatarId: null,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: true,
    };
    const players: GamePlayer[] = [
      asker, { ...asker, playerId: 't', teamId: 2 },
      { ...asker, playerId: 'out', teamId: 2, cardCount: 0 },
      { ...asker, playerId: 'gone', teamId: 2, isEliminated: true },
      { ...asker, playerId: 'other', teamId: 2, displayName: 'Echo' },
    ];
    const { result } = renderHook(() => useReactionBubble(ask, null, players));
    act(() => jest.advanceTimersByTime(0));
    expect(result.current).toMatchObject({ variant: 'denied', replyClip: expect.stringMatching(/denied_lines/) });
    try {
      await act(async () => { await i18n.changeLanguage('fr'); });
      expect(result.current?.text).toContain(i18n.t('asks.reactions.otherPlayer', { name: 'Echo' }));
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it.each(['Ziggy', 'Mochi', 'Nova', 'Tango', 'Pebble', 'Echo', 'Jinx', 'Vega', 'Kalven Legacy'])('matches replies to the visible legacy avatar for %s', displayName => {
    mountSeat('t', {});
    const target: GamePlayer = {
      playerId: 't', displayName, avatarId: null, teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: true, isGuest: false, isCurrentTurn: false,
    };
    const { result, rerender } = renderHook(
      ({ ask }) => useReactionBubble(ask, null, [target]),
      { initialProps: { ask: deniedAsk } },
    );
    const creature = avatar.getAvatarCreature(target.avatarId, displayName);
    const seed = avatar.hashString(`${deniedAsk.askerId}|${deniedAsk.targetId}|${deniedAsk.cardId}`);
    for (const success of [true, false]) {
      rerender({ ask: { ...deniedAsk, success } });
      act(() => jest.advanceTimersByTime(0));
      const kind = success ? 'given' : 'denied';
      const index = seed % (creature === 'raccoon' ? 9 : 5);
      expect(result.current).toMatchObject({
        text: creature === 'raccoon' ? i18n.t(`asks.reactions.${kind}_lines${index}`) : replies[creature][kind][index],
        replyClip: `${creature === 'raccoon' ? 'amuro' : creature}/${success ? 'given' : 'deny'}/${kind}_lines${index}`,
      });
    }
  });

  it.each([true, false])('voices Hue’s reply from the target seat (success=%s)', async success => {
    mountSeat('t', {});
    const target: GamePlayer = { playerId: 't', displayName: 'Ana', avatarId: 'avatar-15', teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false };
    const ask = { ...deniedAsk, voiceEventId: 'a', success };
    const { result } = renderHook(() => useReactionBubble(ask, null, [target]));
    act(() => jest.advanceTimersByTime(0));
    const index = avatar.hashString('a') % 10;
    const clip = 'agent-hue/' + (success ? 'given/given_lines' : 'deny/denied_lines') + index;
    expect(result.current).toMatchObject({ replyClip: clip, text: (hueCaptions as Record<string, string>)[clip] });
    try {
      await act(async () => { await i18n.changeLanguage('ja'); });
      expect(result.current).toMatchObject({ replyClip: undefined, text: i18n.t('asks.reactions.' + (success ? 'given' : 'denied') + '_lines' + index % 9) });
    } finally { await act(async () => { await i18n.changeLanguage('en'); }); }
  });

  it.each([true, false])('mixes both custom recordings with every stock reply (success=%s)', success => {
    mountSeat('t', {});
    const kind = success ? 'given' : 'denied';
    const custom = ['First!', 'Second!'].map((text, slot) => ({
      text, avatarId: 'avatar-3', audioUrl: `https://media.test/${kind}-${slot}.wav`,
    }));
    const target: GamePlayer = {
      playerId: 't', displayName: 'Target', avatarId: 'avatar-3', teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
      customTaunts: { given: [], denied: [], [kind]: custom },
    };
    const { result, rerender } = renderHook(
      ({ ask, player }) => useReactionBubble(ask, null, [player]),
      { initialProps: { ask: { ...deniedAsk, success, voiceEventId: 'a' }, player: target } },
    );
    const seen = new Map<string, string | undefined>();
    for (const voiceEventId of 'abcdefg') {
      rerender({ ask: { ...deniedAsk, success, voiceEventId }, player: target });
      act(() => jest.advanceTimersByTime(0));
      const reply = result.current!;
      if (reply.variant !== kind) throw Error('Missing reply');
      seen.set(reply.text, reply.replyAudioUrl ?? reply.replyClip);
    }
    const stock = replies.frog[kind].map((line, index) => [
      line, `frog/${success ? 'given' : 'deny'}/${kind}_lines${index}`,
    ]);
    expect(Object.fromEntries(seen)).toEqual(Object.fromEntries([...stock, ...custom.map(taunt => [taunt.text, taunt.audioUrl])]));
  });

  it('ignores custom lines with missing recordings and preserves localized replies', async () => {
    mountSeat('t', {});
    const target = {
      playerId: 't', displayName: 'Target', avatarId: 'avatar-3', teamId: 2 as const, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
      customTaunts: { given: [], denied: [{ text: 'Nope!', avatarId: 'avatar-3', audioUrl: '' }] },
    };
    const ask = { ...deniedAsk, voiceEventId: 'turn-j' };
    const { result, rerender } = renderHook(({ player, move }) => useReactionBubble(move, null, [player]), { initialProps: { player: target, move: ask } });
    act(() => jest.advanceTimersByTime(0));
    expect(result.current?.text).not.toBe('Nope!');
    const _nextMove = (player: typeof target) => {
      rerender({ player, move: { ...ask } });
      act(() => jest.advanceTimersByTime(0));
      expect(result.current?.text).toBeTruthy();
    };
    _nextMove({ ...target, customTaunts: { given: [], denied: [{ text: 'Nope!', avatarId: 'avatar-3', audioUrl: 'https://media.test/no.wav' }] } });
    expect(result.current?.text).toBe('Nope!');
    const recording = { text: 'Nope!', avatarId: 'avatar-3', audioUrl: 'https://media.test/no.wav' };
    _nextMove({ ...target, avatarId: 'avatar-4', customTaunts: { given: [], denied: [recording] } });
    expect(result.current?.text).not.toBe('Nope!');
    _nextMove({ ...target, customTaunts: { given: [], denied: [recording] } });
    try {
      await act(async () => { await i18n.changeLanguage('ja'); });
      expect(result.current?.text).not.toBe('Nope!');
    } finally { await act(async () => { await i18n.changeLanguage('en'); }); }
  });

  it.each(['isBot', 'isGuest'])('ignores stale custom snapshot lines on %s seats', flag => {
    mountSeat('t', {});
    const target = {
      playerId: 't', displayName: 'Target', avatarId: 'avatar-3', teamId: 2 as const, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false, [flag]: true,
      customTaunts: { given: [], denied: [{ text: 'Private voice!', avatarId: 'avatar-3', audioUrl: 'https://media.test/no.wav' }] },
    };
    const ask = { ...deniedAsk, voiceEventId: 'turn-j' };
    const { result } = renderHook(() => useReactionBubble(ask, null, [target]));
    act(() => jest.advanceTimersByTime(0));
    expect(result.current?.text).not.toBe('Private voice!');
    expect(result.current).toHaveProperty('replyClip');
  });

  it('keeps the reply of a move when its player gets another name', () => {
    mountSeat('t', {});
    // Without an avatar ID, the name decides whose lines these are.
    const target: GamePlayer = {
      playerId: 't', displayName: 'Ziggy', avatarId: null, teamId: 2, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
    };
    const { result, rerender } = renderHook(({ player }) => useReactionBubble(deniedAsk, null, [player]), { initialProps: { player: target } });
    act(() => jest.advanceTimersByTime(0));
    const reply = result.current;
    expect(reply).toMatchObject({ replyClip: expect.any(String) });
    rerender({ player: { ...target, displayName: 'Echo' } });
    expect(result.current).toEqual(reply);
  });

  it('drops a custom line when its player is blocked, with nothing in its place for that move', () => {
    mountSeat('t', {});
    const target = {
      playerId: 't', displayName: 'Target', avatarId: 'avatar-3', teamId: 2 as const, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
      customTaunts: { given: [], denied: [{ text: 'Private voice!', avatarId: 'avatar-3', audioUrl: 'https://media.test/line.wav' }] },
    };
    const ask = { ...deniedAsk, voiceEventId: 'turn-j' };
    const { result, rerender } = renderHook(({ player, move }: { player: GamePlayer; move: AskResultPayload }) =>
      useReactionBubble(move, null, [player]), { initialProps: { player: target as GamePlayer, move: ask } });
    act(() => jest.advanceTimersByTime(0));
    expect(result.current).toMatchObject({ text: 'Private voice!', replyLine: 'Private voice!', replySpeakerId: 't' });

    jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, blocked: new Set(['t']) });
    try {
      rerender({ player: target, move: ask });
      expect(result.current).toBeNull();
      // The server's next state has another name and no custom lines.
      const hidden = { ...target, displayName: 'Quiet Otter 41', customTaunts: undefined };
      rerender({ player: hidden, move: ask });
      expect(result.current).toBeNull();
      jest.mocked(useSafety).mockReturnValue(NO_SAFETY_STEPS);
      rerender({ player: target, move: ask });
      expect(result.current).toBeNull();

      jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, blocked: new Set(['t']) });
      rerender({ player: hidden, move: { ...ask, cardId: 'KS' } });
      act(() => jest.advanceTimersByTime(0));
      expect(result.current?.text).toBeTruthy();
      expect(result.current).not.toHaveProperty('replyAudioUrl', expect.anything());
    } finally { jest.mocked(useSafety).mockReturnValue(NO_SAFETY_STEPS); }
  });

  it('does not give a second game line to a player who is blocked while the first one shows', () => {
    mountSeat('t', {});
    const target = {
      playerId: 't', displayName: 'Target', avatarId: 'avatar-3', teamId: 2 as const, seatIndex: 0,
      cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
      customTaunts: { given: [], denied: [{ text: 'Private voice!', avatarId: 'avatar-3', audioUrl: 'https://media.test/line.wav' }] },
    };
    const ask = { ...deniedAsk, voiceEventId: 'turn-a' };
    const { result, rerender } = renderHook(({ player }: { player: GamePlayer }) =>
      useReactionBubble(ask, null, [player]), { initialProps: { player: target as GamePlayer } });
    act(() => jest.advanceTimersByTime(0));
    expect(result.current).toMatchObject({ replyClip: expect.any(String) });
    jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, blocked: new Set(['t']) });
    try {
      rerender({ player: target });
      expect(result.current).toBeNull();
      rerender({ player: { ...target, displayName: 'Quiet Otter 41', customTaunts: undefined } });
      expect(result.current).toBeNull();
    } finally { jest.mocked(useSafety).mockReturnValue(NO_SAFETY_STEPS); }
  });

  it('shows a declared bubble immediately for a correct declaration only', () => {
    mountSeat('d', { top: 10, bottom: 70 });
    const { result, rerender } = renderHook(
      ({ declare }: { declare: DeclarationResultPayload }) => useReactionBubble(null, declare, []),
      { initialProps: { declare: correctDeclare } },
    );
    act(() => jest.advanceTimersByTime(20));
    expect(result.current?.variant).toBe('declared');
    expect(result.current?.seat.dataset.playerId).toBe('d');

    act(() => jest.advanceTimersByTime(1200));
    expect(result.current).toBeNull();

    rerender({ declare: { ...correctDeclare, correct: false, halfSuitId: 'low_hearts' } });
    expect(result.current).toBeNull();
    rerender({ declare: { ...correctDeclare, timedOut: true, halfSuitId: 'low_clubs' } });
    expect(result.current).toBeNull();
  });
});

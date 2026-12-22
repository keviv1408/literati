import { act, fireEvent, render, screen } from '@testing-library/react';
import TableVoiceControl from '@/components/TableVoiceControl';
import RewardGift from '@/components/RewardGift';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import { useLanguage } from '@/hooks/useLanguage';
import { getTableAudioContext, playRewardSound } from '@/lib/audio';
import { playLegendaryVoice } from '@/lib/legendaryVoice';
import { soundManager } from '@/lib/soundManager';
import type { AskResultPayload, GamePlayer } from '@/types/game';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: jest.fn(() => 'en') }));
jest.mock('@/lib/audio', () => ({
  AUDIO_SETTINGS_CHANGED: 'audio-settings-changed', getTableAudioContext: jest.fn(), playRewardSound: jest.fn(),
}));
jest.mock('@/lib/soundManager', () => ({ soundManager: { volume: 1 } }));
jest.mock('@/lib/legendaryVoice', () => ({ playLegendaryVoice: jest.fn(), stopLegendaryVoice: jest.fn() }));
jest.mock('@/components/RewardArt', () => () => null);

const READ_MS = 2400;
const REPLY_AT = 2000;
const LONG_QUESTION = 4848;
const SHORT_QUESTION = 1000;
const REPLY_CLIP_MS = 1000;

type Reply = 'silent' | 'muted' | 'failed' | 'recorded';

class MockSource {
  buffer: { label: string } | null = null;
  onended: (() => void) | null = null;
  connect = jest.fn();
  disconnect = jest.fn();
  start = jest.fn();
  stop = jest.fn(() => this.onended?.());
}

const sources: MockSource[] = [];
const fetchMock = jest.fn();
const originalFetch = global.fetch;

function _player(playerId: string, avatarId: string, teamId: number): GamePlayer {
  return { playerId, displayName: playerId, avatarId, seatIndex: teamId, teamId, cardCount: 3,
    isBot: false, isGuest: false, isCurrentTurn: false };
}

function _move(voiceEventId: string, cardId: string, batchCardIds?: string[]): AskResultPayload {
  return { type: 'ask_result', askerId: 'Ann', targetId: 'Leo', cardId, success: false,
    newTurnPlayerId: 'Leo', lastMove: '', voiceEventId, batchCardIds } as AskResultPayload;
}

type TableProps = { move: AskResultPayload; reacting: boolean; muted?: boolean; isBatch?: boolean;
  players: GamePlayer[]; onReply?: (success: boolean) => void };

function Table({ move, reacting, muted = false, isBatch = false, players, onReply }: TableProps) {
  const reaction = useReactionBubble(reacting ? move : null, null, players, 6000);
  const seat = document.querySelector<HTMLElement>('[data-player-id="Ann"]')!;
  const question = reacting ? null : { seat, variant: 'ask' as const, text: 'Got a card?', targetName: 'Leo',
    cards: isBatch ? (move.batchCardIds ?? [move.cardId]) : [move.cardId], voiceEventId: move.voiceEventId };
  return <TableVoiceControl bubble={reaction ?? question} muted={muted} isBatch={isBatch} roomCode="ROOM"
    players={players} move={move} latestAskId={move.voiceEventId} declarationActive={false} botDelayMs={6000}
    getDisplayName={id => id} onReply={onReply} />;
}

function _answers() {
  return screen.queryAllByTestId(/^(given|denied)-speech-bubble-text$/);
}

function _questionShown() {
  return screen.queryByTestId('ask-speech-bubble-text') !== null;
}

async function _advance(ms: number) {
  await act(async () => { jest.advanceTimersByTime(ms); });
}

async function _flush() {
  for (let i = 0; i < 5; i++) await act(async () => {});
}

let table: HTMLDivElement;

beforeEach(() => {
  jest.useFakeTimers();
  sources.length = 0;
  soundManager.volume = 1;
  jest.mocked(useLanguage).mockReturnValue('en');
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  fetchMock.mockReset().mockImplementation(async (url: string) => ({
    ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from(url)).buffer,
  }));
  global.fetch = fetchMock;
  jest.mocked(getTableAudioContext).mockReturnValue({
    currentTime: 0, destination: {},
    createGain: () => ({ gain: { value: 0 }, connect: jest.fn(), disconnect: jest.fn() }),
    decodeAudioData: async (bytes: ArrayBuffer) => ({ label: Buffer.from(bytes).toString(), duration: 1, numberOfChannels: 1, length: 48_000 }),
    createBufferSource: () => {
      const source = new MockSource();
      sources.push(source);
      return source;
    },
  } as unknown as AudioContext);
  table = document.createElement('div');
  table.className = 'game-table-space';
  for (const id of ['Ann', 'Leo']) {
    const seat = document.createElement('div');
    seat.dataset.playerId = id;
    table.append(seat);
  }
  document.body.append(table);
});

afterEach(() => {
  table.remove();
  global.fetch = originalFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe.each([['long', LONG_QUESTION], ['short', SHORT_QUESTION]] as const)('%s question', (_, questionMs) => {
  it.each<Reply>(['silent', 'muted', 'failed', 'recorded'])('shows one %s reply for its full reading time', async reply => {
    // Japanese has no recordings for legendary replies, so Sly's denial has nothing to play.
    if (reply === 'silent') jest.mocked(useLanguage).mockReturnValue('ja');
    if (reply === 'failed') {
      fetchMock.mockImplementation(async (url: string) => url.includes('/deny/')
        ? { ok: false } : { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from(url)).buffer });
    }
    const players = [_player('Ann', 'avatar-1', 1), _player('Leo', reply === 'silent' ? 'avatar-13' : 'avatar-2', 2)];
    const onReply = jest.fn();
    const move = _move('one', '4_d');
    const props = { move, players, muted: reply === 'muted', onReply };
    const view = render(<Table {...props} reacting={false} />);
    await _flush();
    const question = sources[0];
    expect(Boolean(question)).toBe(reply !== 'muted');

    const visibleFrom = reply === 'recorded' ? Math.max(questionMs, REPLY_AT) : REPLY_AT;
    const hideAt = visibleFrom + READ_MS;
    const events = new Map<number, () => void>([[REPLY_AT, () => view.rerender(<Table {...props} reacting />)]]);
    if (question) events.set(questionMs, () => question.onended?.());
    if (reply === 'recorded') events.set(visibleFrom + REPLY_CLIP_MS, () => sources[1].onended?.());
    const checks = new Set([...events.keys(), hideAt - 1, hideAt]);
    for (let at = 100; at < hideAt; at += 100) checks.add(at);
    let elapsed = 0;
    for (const at of [...checks].sort((a, b) => a - b)) {
      await _advance(at - elapsed);
      elapsed = at;
      const step = events.get(at);
      if (step) await act(async () => step());
      await _advance(0);
      await _flush();
      if (at >= visibleFrom && at < hideAt) {
        expect([at, _answers().length, _questionShown()]).toEqual([at, 1, false]);
      }
    }
    expect(_answers()).toHaveLength(0);
    if (reply === 'recorded') expect(sources[1].buffer?.label).toMatch(/\/deny\//);
    expect(onReply.mock.calls).toEqual(reply === 'silent' || reply === 'failed' ? [[false]] : []);
  });
});

it('stops the stale question and its reply caption when the next move starts', async () => {
  jest.mocked(useLanguage).mockReturnValue('ja');
  const players = [_player('Ann', 'avatar-1', 1), _player('Leo', 'avatar-13', 2)];
  const first = _move('one', '4_d');
  const view = render(<Table move={first} players={players} reacting={false} />);
  await _flush();
  const question = sources[0];
  await _advance(REPLY_AT);
  view.rerender(<Table move={first} players={players} reacting />);
  await _advance(0);
  await _flush();
  expect(_answers()).toHaveLength(1);

  const second = _move('two', '5_d');
  view.rerender(<Table move={second} players={players} reacting={false} />);
  await _flush();
  expect(question.stop).toHaveBeenCalledTimes(1);
  expect(_answers()).toHaveLength(0);
  expect(_questionShown()).toBe(true);
});

it('shows one answer per card through a batch that follows a long question', async () => {
  const players = [_player('Ann', 'avatar-1', 1), _player('Leo', 'avatar-2', 2)];
  const single = _move('one', '4_d');
  const view = render(<Table move={single} players={players} reacting={false} />);
  await _flush();
  const question = sources[0];
  await _advance(REPLY_AT);

  const batch = ['5_d', '6_d'];
  const results = batch.map((card, index) => _move('batch-' + index, card, batch));
  for (const result of results) {
    view.rerender(<Table move={result} players={players} reacting={false} isBatch />);
    await _flush();
    expect(question.stop).toHaveBeenCalledTimes(1);
    view.rerender(<Table move={result} players={players} reacting isBatch />);
    await _advance(0);
    await _flush();
    expect(_answers()).toHaveLength(1);
    expect(_questionShown()).toBe(false);
    await _advance(READ_MS - 1);
    expect(_answers()).toHaveLength(1);
    await _advance(1);
    expect(_answers()).toHaveLength(0);
  }
  expect(sources).toHaveLength(1);
});

describe('reward gift fanfare', () => {
  const reward = { id: 'avatar-13', kind: 'avatar', games: 5 } as Parameters<typeof RewardGift>[0]['reward'];

  it.each([[true, 0.3], [false, 1]])('voice playing=%s sets the unwrap volume to %s', (voiced, volume) => {
    jest.mocked(playRewardSound).mockClear();
    jest.mocked(playLegendaryVoice).mockReturnValue(voiced ? jest.fn() : undefined);
    render(<RewardGift reward={reward} title="gift" onOpen={jest.fn()} />);
    fireEvent.click(screen.getByRole('button'));
    const unwrap = jest.mocked(playRewardSound).mock.calls.find(([cue]) => cue === 'unwrap')!;
    expect(unwrap[1]()).toBe(volume);
  });
});

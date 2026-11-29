import { act, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import TableVoiceControl from '@/components/TableVoiceControl';
import { getTableAudioContext } from '@/lib/audio';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => 'en' }));
jest.mock('@/lib/audio', () => ({ getTableAudioContext: jest.fn(), unlockGameAudio: jest.fn() }));
jest.mock('@/lib/soundManager', () => ({ soundManager: { volume: 1 } }));

type Props = ComponentProps<typeof TableVoiceControl>;
const originalFetch = global.fetch;
const fetchMock = jest.fn();
const seat = document.createElement('div');

class MockSource {
  buffer: { label: string } | null = null;
  onended: (() => void) | null = null;
  connect = jest.fn();
  disconnect = jest.fn();
  start = jest.fn();
  stop = jest.fn();
}

const sources: MockSource[] = [];

function _props(roomCode: string): Props {
  return {
    roomCode, rosterKey: JSON.stringify([[1, roomCode], [2, 'Leo']]), bearerToken: 'guest-token',
    muted: false, bubble: null, move: null, declarationActive: false, getDisplayName: id => id,
  };
}

function _ask(roomCode: string, voiceEventId: string, cardId: string): Partial<Props> {
  return {
    latestAskId: voiceEventId,
    bubble: { seat, variant: 'ask', text: '', askerName: roomCode, targetName: 'Leo', cards: [cardId] },
    move: { type: 'ask_result', askerId: roomCode, targetId: 'Leo', cardId, success: true,
      newTurnPlayerId: roomCode, lastMove: '', voiceEventId },
  };
}

function _servePack(pack: Promise<Record<string, string>>) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/table-voice/mp3')) return { ok: true, json: () => pack };
    return { ok: true, arrayBuffer: () => Uint8Array.from(Buffer.from(url)).buffer };
  });
}

function _clipLabels() {
  return sources.map(source => source.buffer?.label);
}

beforeEach(() => {
  sources.length = 0;
  fetchMock.mockReset();
  global.fetch = fetchMock;
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  jest.mocked(getTableAudioContext).mockReturnValue({
    currentTime: 0, destination: {},
    createGain: () => ({ gain: { value: 0 }, connect: jest.fn(), disconnect: jest.fn() }),
    decodeAudioData: async (bytes: ArrayBuffer) => ({ label: Buffer.from(bytes).toString(), duration: 1 }),
    createBufferSource: () => {
      const source = new MockSource();
      sources.push(source);
      return source;
    },
  } as unknown as AudioContext);
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

it('stops scheduled audio and drops a queued reply when the next ask arrives', async () => {
  const props = _props('TURNS');
  _servePack(Promise.resolve({ 'TURNS asks Leo': btoa('intro') }));
  const view = render(<TableVoiceControl {...props} />);
  await act(async () => {});
  const first = { ...props, ..._ask(props.roomCode, 'first', '1_s') };
  view.rerender(<TableVoiceControl {...first} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['intro', '/sounds/table/en/amuro/ask/1_s.wav']);
  expect(sources[0].start).toHaveBeenCalledWith(0.02);
  expect(sources[1].start).toHaveBeenCalledWith(1.02);

  const reply = { seat, variant: 'given' as const, text: '', replyKey: 'asks.reactions.given_lines1' };
  view.rerender(<TableVoiceControl {...first} bubble={reply} />);
  view.rerender(<TableVoiceControl {...first} bubble={reply} latestAskId="second" />);
  const previous = [...sources];
  for (const source of previous) expect(source.stop).toHaveBeenCalledTimes(1);

  view.rerender(<TableVoiceControl {...props} {..._ask(props.roomCode, 'second', '2_c')} />);
  await act(async () => {});
  expect(_clipLabels().slice(2)).toEqual(['intro', '/sounds/table/en/amuro/ask/2_c.wav']);
  await act(async () => { previous.forEach(source => source.onended?.()); });
  expect(_clipLabels()).toHaveLength(4);
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/sounds/table/en/amuro/given/given_lines1.wav');
});

it.each(['empty', 'slow'])('plays only the question when the name pack is %s', async state => {
  const props = _props(state);
  let deliver!: (recordings: Record<string, string>) => void;
  const pack = new Promise<Record<string, string>>(resolve => { deliver = resolve; });
  _servePack(pack);
  const view = render(<TableVoiceControl {...props} />);
  if (state === 'empty') await act(async () => { deliver({}); });
  view.rerender(<TableVoiceControl {...props} {..._ask(props.roomCode, 'ask', '3_d')} />);
  await act(async () => {});
  const question = '/sounds/table/en/amuro/ask/3_d.wav';
  expect(_clipLabels()).toEqual([question]);
  expect(sources[0].start).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('status')).toBeNull();
  await act(async () => {
    sources[0].onended?.();
    if (state === 'slow') deliver({ 'slow asks Leo': btoa('late intro') });
  });
  expect(_clipLabels()).toEqual([question]);
});

it('shares the room pack across mute changes and a remount for the same roster', async () => {
  const props = _props('CACHE');
  _servePack(Promise.resolve({ 'CACHE asks Leo': btoa('cached intro') }));
  const first = render(<TableVoiceControl {...props} />);
  await act(async () => {});
  first.rerender(<TableVoiceControl {...props} muted />);
  first.rerender(<TableVoiceControl {...props} />);
  first.unmount();
  const second = render(<TableVoiceControl {...props} />);
  await act(async () => {});
  second.rerender(<TableVoiceControl {...props} {..._ask(props.roomCode, 'ask', '4_h')} />);
  await act(async () => {});
  const downloads = fetchMock.mock.calls.filter(([url]) => url.endsWith('/table-voice/mp3'));
  expect(downloads).toHaveLength(1);
  expect(_clipLabels()).toEqual(['cached intro', '/sounds/table/en/amuro/ask/4_h.wav']);
});

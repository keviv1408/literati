import { act, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import AskSpeechBubbleOverlay from '@/components/AskSpeechBubbleOverlay';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import type { GamePlayer } from '@/types/game';
import replies from '@/locales/en-avatar-replies.json';
import TableVoiceControl from '@/components/TableVoiceControl';
import { getTableAudioContext } from '@/lib/audio';
import { useLanguage } from '@/hooks/useLanguage';
import { soundManager } from '@/lib/soundManager';
import { tableVoiceRosterKey } from '@/lib/tableSpeech';
import { i18n } from '@/lib/i18n';
import { AVATAR_VOICES } from '../../test/avatarVoices';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: jest.fn(() => 'en') }));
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
    muted: false, bubble: null, move: null, players: [], declarationActive: false, getDisplayName: id => id,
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
  jest.mocked(useLanguage).mockReturnValue('en');
  soundManager.volume = 1;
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

  const reply = { seat, variant: 'given' as const, text: '', replyClip: 'amuro/given/given_lines1' };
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

it.each(AVATAR_VOICES.flatMap((voice, index) => [true, false].map(success => ({
  voice, askerVoice: AVATAR_VOICES[(index + 1) % AVATAR_VOICES.length], success,
}))))('queues a different asker voice before $voice reply (success=$success)', async ({ voice, askerVoice, success }) => {
  const [avatarId, creature, folder] = voice;
  const player: GamePlayer = {
    playerId: 'Leo', displayName: 'Leo', avatarId, seatIndex: 0, teamId: 1,
    cardCount: 2, isBot: false, isGuest: false, isCurrentTurn: false,
  };
  const props = _props(avatarId + success);
  const asker: GamePlayer = { ...player, playerId: props.roomCode, displayName: props.roomCode, avatarId: askerVoice[0] };
  const auth = success ? { bearerToken: null, spectatorToken: 'viewer' } : { bearerToken: 'guest-token' };
  const move = { ..._ask(props.roomCode, 'test', '4_d').move!, success };
  function Table({ reacting = false, turn = 'asker', idle = false }: { reacting?: boolean; turn?: string; idle?: boolean }) {
    const players = [{ ...asker }, { ...player }];
    const reaction = useReactionBubble(reacting ? move : null, null, players);
    const bubble = idle ? null : reacting ? reaction : _ask(props.roomCode, 'test', '4_d').bubble!;
    return <div className="game-table-space">
      <div data-player-id={player.playerId} />
      {bubble && <AskSpeechBubbleOverlay bubble={bubble} />}
      <TableVoiceControl {...props} {...auth} players={players} rosterKey={tableVoiceRosterKey(players)} move={move} bubble={bubble} currentTurnId={turn} />
    </div>;
  }
  _servePack(Promise.resolve({ [props.roomCode + ' asks Leo']: btoa('narrator') }));
  const view = render(<Table idle />);
  await act(async () => {});
  view.rerender(<Table />);
  await act(async () => {});
  const question = `/sounds/table/en/${askerVoice[2]}/ask/4_d.wav`;
  expect(_clipLabels()).toEqual(['narrator', question]);
  const asking = [...sources];
  view.rerender(<Table turn="target" />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['narrator', question]);
  asking.forEach(source => expect(source.stop).not.toHaveBeenCalled());
  view.rerender(<Table reacting turn="target" />);
  const kind = success ? 'given' : 'denied';
  const bubble = await screen.findByTestId(kind + '-speech-bubble-text');
  const lines = creature === 'raccoon'
    ? Array.from({ length: 9 }, (_, index) => i18n.t(`asks.reactions.${kind}_lines${index}`))
    : replies[creature][kind];
  const index = lines.indexOf(bubble.textContent!);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(_clipLabels()).toHaveLength(2);
  await act(async () => { asking.forEach(source => source.onended?.()); });
  await waitFor(() => expect(_clipLabels()).toEqual([
    'narrator', question, `/sounds/table/en/${folder}/${success ? 'given' : 'deny'}/${kind}_lines${index}.wav`,
  ]));
  view.rerender(<Table reacting turn="next" />);
  await act(async () => {});
  expect(sources).toHaveLength(3);
  sources.forEach(source => {
    expect(source.start).toHaveBeenCalledTimes(1);
    expect(source.stop).not.toHaveBeenCalled();
  });
  expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/table-voice/mp3'), {
    headers: { Authorization: success ? 'Spectator viewer' : 'Bearer guest-token' },
  });
});

it.each(['muted', 'volume', 'locked', 'batch', 'locale', 'superseded', 'declaration'])('suppresses playback for %s', async safeguard => {
  const props = { ..._props(safeguard), ..._ask(safeguard, 'test', '4_d') };
  _servePack(Promise.resolve({}));
  if (safeguard === 'muted') props.muted = true;
  if (safeguard === 'volume') soundManager.volume = 0;
  if (safeguard === 'locked') jest.mocked(getTableAudioContext).mockReturnValue(null);
  if (safeguard === 'batch') props.isBatch = true;
  if (safeguard === 'locale') jest.mocked(useLanguage).mockReturnValue('ja');
  if (safeguard === 'superseded') props.latestAskId = 'next';
  if (safeguard === 'declaration') props.declarationActive = true;
  render(<TableVoiceControl {...props} />);
  await act(async () => {});
  expect(sources).toHaveLength(0);
  expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('/sounds/'))).toHaveLength(0);
});

it.each(['mute', 'batch', 'locale', 'declaration', 'unmount'])('stops playback and drops queued replies on %s', async safeguard => {
  const props = _props('interrupt-' + safeguard);
  _servePack(Promise.resolve({}));
  const view = render(<TableVoiceControl {...props} {..._ask(props.roomCode, 'test', '4_d')} />);
  await act(async () => {});
  expect(sources).toHaveLength(1);
  const reply = { seat, variant: 'given' as const, text: '', replyClip: 'frog/given/given_lines0' };
  const next = { ...props, ..._ask(props.roomCode, 'test', '4_d'), bubble: reply };
  view.rerender(<TableVoiceControl {...next} />);
  if (safeguard === 'unmount') view.unmount();
  else {
    if (safeguard === 'locale') jest.mocked(useLanguage).mockReturnValue('ja');
    view.rerender(<TableVoiceControl {...next} muted={safeguard === 'mute'} isBatch={safeguard === 'batch'} declarationActive={safeguard === 'declaration'} />);
  }
  expect(sources[0].stop).toHaveBeenCalledTimes(1);
  await act(async () => { sources[0].onended?.(); });
  expect(sources).toHaveLength(1);
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/sounds/table/en/frog/given/given_lines0.wav');
});

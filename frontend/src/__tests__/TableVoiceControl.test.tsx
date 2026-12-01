import { act, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import type { GamePlayer } from '@/types/game';
import replies from '@/locales/en-avatar-replies.json';
import TableVoiceControl from '@/components/TableVoiceControl';
import { getTableAudioContext } from '@/lib/audio';
import { useLanguage } from '@/hooks/useLanguage';
import { soundManager } from '@/lib/soundManager';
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
    roomCode,
    muted: false, bubble: null, move: null, players: [], declarationActive: false, getDisplayName: id => id,
  };
}

function _ask(roomCode: string, voiceEventId: string, cardId: string): Partial<Props> {
  return {
    latestAskId: voiceEventId,
    bubble: { seat, variant: 'ask', text: '', targetName: 'Leo', cards: [cardId] },
    move: { type: 'ask_result', askerId: roomCode, targetId: 'Leo', cardId, success: true,
      newTurnPlayerId: roomCode, lastMove: '', voiceEventId },
  };
}

function _clipLabels() {
  return sources.map(source => source.buffer?.label);
}

beforeEach(() => {
  sources.length = 0;
  fetchMock.mockReset().mockImplementation(async (url: string) => ({
    ok: true, arrayBuffer: () => Uint8Array.from(Buffer.from(url)).buffer,
  }));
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
  const view = render(<TableVoiceControl {...props} />);
  await act(async () => {});
  const first = { ...props, ..._ask(props.roomCode, 'first', '1_s') };
  view.rerender(<TableVoiceControl {...first} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/ask/1_s.mp3']);
  expect(sources[0].start).toHaveBeenCalledWith(0.02);

  const reply = { seat, variant: 'given' as const, text: '', replyClip: 'amuro/given/given_lines1' };
  view.rerender(<TableVoiceControl {...first} bubble={reply} />);
  view.rerender(<TableVoiceControl {...first} bubble={reply} latestAskId="second" />);
  const previous = [...sources];
  for (const source of previous) expect(source.stop).toHaveBeenCalledTimes(1);

  view.rerender(<TableVoiceControl {...props} {..._ask(props.roomCode, 'second', '2_c')} />);
  await act(async () => {});
  expect(_clipLabels().slice(1)).toEqual(['/sounds/table/en/amuro/ask/2_c.mp3']);
  await act(async () => { previous.forEach(source => source.onended?.()); });
  expect(_clipLabels()).toHaveLength(2);
  expect(_clipLabels()).not.toContain('/sounds/table/en/amuro/given/given_lines1.mp3');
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
  const move = { ..._ask(props.roomCode, 'test', '4_d').move!, success };
  function Table({ reacting = false, turn = 'asker', idle = false }: { reacting?: boolean; turn?: string; idle?: boolean }) {
    const players = [{ ...asker }, { ...player }];
    const reaction = useReactionBubble(reacting ? move : null, null, players);
    const bubble = idle ? null : reacting ? reaction : _ask(props.roomCode, 'test', '4_d').bubble!;
    return <div className="game-table-space">
      <div data-player-id={player.playerId} />
      <TableVoiceControl {...props} players={players} move={move} bubble={bubble} currentTurnId={turn} />
    </div>;
  }
  const view = render(<Table idle />);
  await act(async () => {});
  view.rerender(<Table />);
  await act(async () => {});
  const question = `/sounds/table/en/${askerVoice[2]}/ask/4_d.mp3`;
  expect(_clipLabels()).toEqual([question]);
  const asking = [...sources];
  view.rerender(<Table turn="target" />);
  await act(async () => {});
  expect(_clipLabels()).toEqual([question]);
  asking.forEach(source => expect(source.stop).not.toHaveBeenCalled());
  view.rerender(<Table reacting turn="target" />);
  const kind = success ? 'given' : 'denied';
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId(kind + '-speech-bubble-text')).toBeNull();
  expect(_clipLabels()).toHaveLength(1);
  await act(async () => { asking.forEach(source => source.onended?.()); });
  const bubble = await screen.findByTestId(kind + '-speech-bubble-text');
  const lines = creature === 'raccoon'
    ? Array.from({ length: 9 }, (_, index) => i18n.t(`asks.reactions.${kind}_lines${index}`))
    : replies[creature][kind];
  const index = lines.indexOf(bubble.textContent!);
  expect(index).toBeGreaterThanOrEqual(0);
  await waitFor(() => expect(_clipLabels()).toEqual([
    question, `/sounds/table/en/${folder}/${success ? 'given' : 'deny'}/${kind}_lines${index}.mp3`,
  ]));
  view.rerender(<Table reacting turn="next" />);
  await act(async () => {});
  expect(sources).toHaveLength(2);
  sources.forEach(source => {
    expect(source.start).toHaveBeenCalledTimes(1);
    expect(source.stop).not.toHaveBeenCalled();
  });
  expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual(_clipLabels().sort());
});

it('lets a late reply finish speaking and gives a short reply its reading time from playback', async () => {
  jest.useFakeTimers();
  const table = document.createElement('div');
  table.className = 'game-table-space';
  table.append(seat);
  document.body.append(table);
  try {
    const props = { ..._props('PACE'), ..._ask('PACE', 'one', '4_d'), botDelayMs: 6000 };
    const view = render(<TableVoiceControl {...props} />);
    await act(async () => {});
    const reply = { seat, variant: 'denied' as const, text: 'Go fish', replyClip: 'amuro/deny/denied_lines1' };
    view.rerender(<TableVoiceControl {...props} bubble={reply} />);
    await act(async () => { jest.advanceTimersByTime(2500); });
    view.rerender(<TableVoiceControl {...props} bubble={null} />);
    expect(screen.getByTestId('ask-speech-bubble')).toBeVisible();
    await act(async () => { sources[0].onended?.(); });
    view.rerender(<TableVoiceControl {...props} move={null} bubble={null} />);
    expect(screen.getByTestId('denied-speech-bubble')).toBeVisible();
    expect(sources[1].stop).not.toHaveBeenCalled();
    await act(async () => { sources[1].onended?.(); });
    act(() => jest.advanceTimersByTime(2399));
    expect(screen.getByTestId('denied-speech-bubble')).toBeVisible();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.queryByTestId('denied-speech-bubble')).toBeNull();
  } finally {
    table.remove();
    jest.useRealTimers();
  }
});

it('plays an available reply even when the question recording is still loading', async () => {
  let failQuestion!: () => void;
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { failQuestion = () => resolve({ ok: false }); }));
  const props = { ..._props('LATE'), ..._ask('LATE', 'one', '4_d') };
  const view = render(<TableVoiceControl {...props} />);
  const reply = { seat, variant: 'given' as const, text: 'Here', replyClip: 'amuro/given/given_lines1' };
  view.rerender(<TableVoiceControl {...props} bubble={reply} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/given/given_lines1.mp3']);
  await act(async () => { failQuestion(); });
  expect(sources).toHaveLength(1);
});

it.each(['muted', 'volume', 'locked', 'batch', 'superseded', 'declaration'])('suppresses playback for %s', async safeguard => {
  const props = { ..._props(safeguard), ..._ask(safeguard, 'test', '4_d') };
  if (safeguard === 'muted') props.muted = true;
  if (safeguard === 'volume') soundManager.volume = 0;
  if (safeguard === 'locked') jest.mocked(getTableAudioContext).mockReturnValue(null);
  if (safeguard === 'batch') props.isBatch = true;
  if (safeguard === 'superseded') props.latestAskId = 'next';
  if (safeguard === 'declaration') props.declarationActive = true;
  render(<TableVoiceControl {...props} />);
  await act(async () => {});
  expect(sources).toHaveLength(0);
  expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('/sounds/'))).toHaveLength(0);
});

it.each(['mute', 'batch', 'declaration', 'unmount'])('stops playback and drops queued replies on %s', async safeguard => {
  const props = _props('interrupt-' + safeguard);
  const view = render(<TableVoiceControl {...props} {..._ask(props.roomCode, 'test', '4_d')} />);
  await act(async () => {});
  expect(sources).toHaveLength(1);
  const reply = { seat, variant: 'given' as const, text: '', replyClip: 'frog/given/given_lines0' };
  const next = { ...props, ..._ask(props.roomCode, 'test', '4_d'), bubble: reply };
  view.rerender(<TableVoiceControl {...next} />);
  if (safeguard === 'unmount') view.unmount();
  else {
    view.rerender(<TableVoiceControl {...next} muted={safeguard === 'mute'} isBatch={safeguard === 'batch'} declarationActive={safeguard === 'declaration'} />);
  }
  expect(sources[0].stop).toHaveBeenCalledTimes(1);
  await act(async () => { sources[0].onended?.(); });
  expect(sources).toHaveLength(1);
  expect(_clipLabels()).not.toContain('/sounds/table/en/frog/given/given_lines0.mp3');
});

it('plays saved custom URLs directly and does not repeat on roster rerenders', async () => {
  const props = { ..._props('CUSTOM'), ..._ask('CUSTOM', 'event', '4_d') };
  const reply = { seat, variant: 'given' as const, text: 'Enjoy!', replyAudioUrl: 'https://media.test/custom.wav' };
  const view = render(<TableVoiceControl {...props} bubble={reply} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['https://media.test/custom.wav']);
  view.rerender(<TableVoiceControl {...props} bubble={{ ...reply }} players={[]} />);
  await act(async () => {});
  expect(sources).toHaveLength(1);
});

it.each(['ja', 'es', 'fr', 'pt-BR'] as const)('stops English and loads %s audio for the same card on a language change', async language => {
  const props = { ..._props('LANG'), ..._ask('LANG', 'one', '6_d'),
    players: [{ avatarId: 'avatar-3', playerId: 'LANG', displayName: 'Maya' } as GamePlayer] };
  const view = render(<TableVoiceControl {...props} />);
  await waitFor(() => expect(_clipLabels()).toEqual(['/sounds/table/en/frog/ask/6_d.mp3']));
  jest.mocked(useLanguage).mockReturnValue(language);
  view.rerender(<TableVoiceControl {...props} />);
  await waitFor(() => expect(_clipLabels()).toEqual([
    '/sounds/table/en/frog/ask/6_d.mp3', `/sounds/table/${language}/frog/ask/6_d.mp3`,
  ]));
  expect(sources[0].stop).toHaveBeenCalledTimes(1);
});

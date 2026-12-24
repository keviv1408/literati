import { act, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { NO_SAFETY_STEPS, useSafety } from '@/contexts/SafetyContext';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import type { GamePlayer } from '@/types/game';
import mangoCaptions from '@/locales/en-mango.json';
import replies from '@/locales/en-avatar-replies.json';
import TableVoiceControl from '@/components/TableVoiceControl';
import { AUDIO_SETTINGS_CHANGED, getTableAudioContext } from '@/lib/audio';
import { useLanguage } from '@/hooks/useLanguage';
import { soundManager } from '@/lib/soundManager';
import { i18n } from '@/lib/i18n';
import { AVATAR_VOICES } from '../../test/avatarVoices';

jest.mock('@/contexts/SafetyContext', () => {
  const actual = jest.requireActual('@/contexts/SafetyContext');
  return { ...actual, useSafety: jest.fn(() => actual.NO_SAFETY_STEPS) };
});
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: jest.fn(() => 'en') }));
jest.mock('@/lib/audio', () => ({ AUDIO_SETTINGS_CHANGED: 'audio-settings-changed', getTableAudioContext: jest.fn(), unlockGameAudio: jest.fn() }));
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
let clipBytes = 0;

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
  clipBytes = 400_000;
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
    decodeAudioData: async (bytes: ArrayBuffer) => ({
      label: Buffer.from(bytes).toString(), duration: 1, numberOfChannels: 2, length: clipBytes / 8,
    }),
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

it('stops an interrupted question and plays the same turn’s reply after returning', async () => {
  const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const props = { ..._props('RETURN'), ..._ask('RETURN', 'one', '4_d') };
  const view = render(<TableVoiceControl {...props} />);
  await act(async () => {});
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(sources[0].stop).toHaveBeenCalled();
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(sources).toHaveLength(1);
  const reply = { seat, variant: 'given' as const, text: '', replyClip: 'amuro/given/given_lines1' };
  view.rerender(<TableVoiceControl {...props} bubble={reply} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/ask/4_d.mp3', '/sounds/table/en/amuro/given/given_lines1.mp3']);
});

it('skips moves received while the table is hidden without replaying them on return', async () => {
  const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const props = _props('HIDDEN');
  const view = render(<TableVoiceControl {...props} />);
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  view.rerender(<TableVoiceControl {...props} {..._ask('HIDDEN', 'missed', '3_d')} />);
  await act(async () => {});
  expect(fetchMock).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  view.rerender(<TableVoiceControl {...props} {..._ask('HIDDEN', 'live', '5_d')} />);
  await act(async () => {});
  expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/ask/5_d.mp3']);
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

it('shows the Mango workbook caption for each ask pattern, including while muted', async () => {
  const table = document.createElement('div');
  table.className = 'game-table-space';
  table.append(seat);
  document.body.append(table);
  const player: GamePlayer = {
    playerId: 'me', displayName: 'Me', avatarId: 'avatar-14', seatIndex: 0, teamId: 1,
    cardCount: 4, isBot: false, isGuest: false, isCurrentTurn: true,
  };
  const props = { ..._props('MANGO'), players: [player] };
  const view = render(<TableVoiceControl {...props} />);
  try {
    for (const voiceEventId of ['a', 'b', 'c', 'd', 'e']) {
      const move = { ..._ask('me', voiceEventId, '7_s').move!, voiceEventId };
      const bubble = { variant: 'ask' as const, cards: ['7_s'], askerId: 'me', voiceEventId, seat, text: '' };
      view.rerender(<TableVoiceControl {...props} bubble={bubble} move={move} />);
      await act(async () => {});
      const url = _clipLabels().at(-1)!;
      const clip = url.slice('/sounds/table/en/'.length, -4);
      const caption = (mangoCaptions as Record<string, string>)[clip];
      expect(caption).toBeTruthy();
      expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent(caption);
      view.rerender(<TableVoiceControl {...props} bubble={bubble} move={move} muted />);
      expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent(caption);
    }
    expect(new Set(_clipLabels()).size).toBe(5);
  } finally {
    view.unmount();
    table.remove();
  }
});

it('keeps only the latest Mango ask when repeated asks share a recording that is still loading', async () => {
  const props = _props('repeat');
  const player: GamePlayer = {
    playerId: 'me', displayName: 'Me', avatarId: 'avatar-14', seatIndex: 0, teamId: 1,
    cardCount: 4, isBot: false, isGuest: false, isCurrentTurn: true,
  };
  let finishLoading!: () => void;
  fetchMock.mockImplementationOnce((url: string) => new Promise(resolve => {
    finishLoading = () => resolve({ ok: true, arrayBuffer: () => Uint8Array.from(Buffer.from(url)).buffer });
  }));
  function ask(voiceEventId: string) {
    const move = _ask('me', voiceEventId, '7_s').move!;
    const bubble = { variant: 'ask' as const, cards: ['7_s'], askerId: 'me', voiceEventId, seat, text: '' };
    return <TableVoiceControl {...props} players={[player]} bubble={bubble} move={move} latestAskId={voiceEventId} />;
  }
  const view = render(ask('a'));
  view.rerender(ask('f'));
  await act(async () => { finishLoading(); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(_clipLabels()).toHaveLength(1);
  await act(async () => { sources[0].onended?.(); });
  view.rerender(ask('k'));
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(_clipLabels()).toEqual([fetchMock.mock.calls[0][0], fetchMock.mock.calls[0][0]]);
});

it('updates a playing voice when the volume changes mid-line', async () => {
  const audio = getTableAudioContext()!;
  const gain = audio.createGain();
  jest.spyOn(audio, 'createGain').mockReturnValue(gain);
  render(<TableVoiceControl {..._props('volume-change')} {..._ask('volume-change', 'one', '1_s')} />);
  await act(async () => {});
  expect(gain.gain.value).toBe(1);
  soundManager.volume = 0;
  window.dispatchEvent(new Event(AUDIO_SETTINGS_CHANGED));
  expect(gain.gain.value).toBe(0);
  expect(sources).toHaveLength(1);
});

describe('decoded clip memory', () => {
  const MIB = 1024 * 1024;
  const clipUrl = (card: string) => `/sounds/table/en/amuro/ask/${card}.mp3`;
  const fetches = (card: string) => fetchMock.mock.calls.filter(([url]) => url === clipUrl(card)).length;

  function _table() {
    const props = _props('MEMORY');
    const view = render(<TableVoiceControl {...props} />);
    let turn = 0;
    return {
      async ask(card: string, reply?: string) {
        await act(async () => { sources.forEach(source => source.onended?.()); });
        const asked = { ...props, ..._ask(props.roomCode, `ask-${++turn}`, card) };
        view.rerender(<TableVoiceControl {...asked} />);
        await act(async () => {});
        if (!reply) return;
        view.rerender(<TableVoiceControl {...asked} bubble={{ seat, variant: 'given', text: '', replyClip: reply }} />);
        await act(async () => {});
      },
    };
  }

  it('drops the line heard longest ago once the decoded clips pass the budget', async () => {
    clipBytes = 2 * MIB;
    const table = _table();
    for (const card of ['1_s', '2_s', '3_s', '4_s']) await table.ask(card);
    await table.ask('1_s');
    expect(fetches('1_s')).toBe(1);

    await table.ask('5_s');
    await table.ask('1_s');
    expect(fetches('1_s')).toBe(1);
    await table.ask('2_s');
    expect(fetches('2_s')).toBe(2);
  });

  it('keeps the playing question and the reply waiting behind it even when they pass the budget together', async () => {
    clipBytes = 6 * MIB;
    const table = _table();
    await table.ask('1_s', 'amuro/given/given_lines1');
    expect(_clipLabels()).toEqual([clipUrl('1_s')]);
    await act(async () => { sources[0].onended?.(); });
    expect(_clipLabels()).toEqual([clipUrl('1_s'), '/sounds/table/en/amuro/given/given_lines1.mp3']);
    await table.ask('1_s', 'amuro/given/given_lines1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never drops a clip that is still loading', async () => {
    clipBytes = 6 * MIB;
    const slow = Promise.withResolvers<void>();
    const load = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === clipUrl('1_s')) await slow.promise;
      return load(url);
    });
    const table = _table();
    await table.ask('1_s');
    await table.ask('2_s');
    await table.ask('3_s');
    await table.ask('1_s');
    await act(async () => { slow.resolve(); });
    expect(fetches('1_s')).toBe(1);
    expect(_clipLabels().at(-1)).toBe(clipUrl('1_s'));
  });
});

describe('a blocked player’s custom line', () => {
  const clipUrl = 'https://media.test/user/7c9e6679-7425-40de-944b-e07fc1f90ae7.wav';
  const custom = { seat, variant: 'given' as const, text: 'Enjoy!', replyLine: 'Enjoy!', replyAudioUrl: clipUrl, replySpeakerId: 'Leo' };
  const stock = { seat, variant: 'given' as const, text: 'Here', replyClip: 'amuro/given/given_lines1' };
  const _block = (...ids: string[]) => jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, blocked: new Set(ids) });
  const heardLine = jest.fn();
  let table: HTMLElement;

  beforeEach(() => {
    heardLine.mockClear();
    jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, heardLine });
    table = document.createElement('div');
    table.className = 'game-table-space';
    table.append(seat);
    document.body.append(table);
  });
  afterEach(() => { table.remove(); jest.mocked(useSafety).mockReturnValue(NO_SAFETY_STEPS); });

  it('stops while it plays, and nothing replaces it', async () => {
    const props = { ..._props('STOP'), ..._ask('STOP', 'event', '4_d') };
    const view = render(<TableVoiceControl {...props} bubble={custom} />);
    await act(async () => {});
    expect(_clipLabels()).toEqual([clipUrl]);
    _block('Leo');
    view.rerender(<TableVoiceControl {...props} bubble={custom} />);
    expect(sources[0].stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('given-speech-bubble')).toBeNull();
    view.rerender(<TableVoiceControl {...props} bubble={null} />);
    await act(async () => { sources[0].onended?.(); });
    expect(sources).toHaveLength(1);
    expect(screen.queryByTestId('given-speech-bubble')).toBeNull();
  });

  it.each(['queued', 'still loading'])('never starts when it is %s, while the question of another player goes on', async state => {
    const props = { ..._props('QUEUE'), ..._ask('QUEUE', 'event', '4_d') };
    const onReply = jest.fn();
    const view = render(<TableVoiceControl {...props} onReply={onReply} />);
    await act(async () => {});
    let finish = () => {};
    if (state === 'still loading') {
      fetchMock.mockImplementationOnce((url: string) => new Promise(resolve => {
        finish = () => resolve({ ok: true, arrayBuffer: () => Uint8Array.from(Buffer.from(url)).buffer });
      }));
    }
    view.rerender(<TableVoiceControl {...props} onReply={onReply} bubble={custom} />);
    await act(async () => {});
    _block('Leo');
    view.rerender(<TableVoiceControl {...props} onReply={onReply} bubble={custom} />);
    // An undone block must not bring the line back in the middle of the move.
    _block();
    view.rerender(<TableVoiceControl {...props} onReply={onReply} bubble={null} />);
    expect(sources[0].stop).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    await act(async () => { sources[0].onended?.(); });
    expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/ask/4_d.mp3']);
    expect(onReply).not.toHaveBeenCalled();
    expect(screen.queryByTestId('given-speech-bubble')).toBeNull();
  });

  it('says the new name in a question that is still being spoken', async () => {
    const props = { ..._props('NAME'), ..._ask('NAME', 'event', '4_d') };
    const view = render(<TableVoiceControl {...props} getDisplayName={() => 'Leo'} />);
    await act(async () => {});
    expect(screen.getByTestId('ask-speech-bubble')).toHaveTextContent('Leo');
    _block('Leo');
    view.rerender(<TableVoiceControl {...props} bubble={null} getDisplayName={() => 'Quiet Otter 41'} />);
    expect(screen.getByTestId('ask-speech-bubble')).toHaveTextContent('Quiet Otter 41');
    expect(document.body.innerHTML).not.toContain('Leo');
    expect(sources).toHaveLength(1);
  });

  it('leaves the clips of everyone else alone', async () => {
    const props = { ..._props('OTHER'), ..._ask('OTHER', 'event', '4_d') };
    const view = render(<TableVoiceControl {...props} bubble={custom} />);
    await act(async () => {});
    _block('Mia');
    view.rerender(<TableVoiceControl {...props} bubble={custom} />);
    await act(async () => {});
    expect(sources).toHaveLength(1);
    expect(sources[0].stop).not.toHaveBeenCalled();
    expect(screen.getByTestId('given-speech-bubble')).toBeVisible();
  });

  it('still plays a game voice of a blocked player', async () => {
    _block('Leo');
    render(<TableVoiceControl {..._props('STOCK')} {..._ask('STOCK', 'event', '4_d')} bubble={stock} />);
    await act(async () => {});
    expect(_clipLabels()).toEqual(['/sounds/table/en/amuro/given/given_lines1.mp3']);
  });

  it.each([1, 0])('remembers the line it showed, for a report (volume %i)', async volume => {
    soundManager.volume = volume;
    const props = { ..._props('HEARD'), ..._ask('HEARD', 'event', '4_d') };
    const view = render(<TableVoiceControl {...props} bubble={custom} />);
    await act(async () => {});
    view.rerender(<TableVoiceControl {...props} bubble={{ ...custom }} />);
    expect(heardLine.mock.calls).toEqual([['Leo', { lineId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', text: 'Enjoy!', roomCode: 'HEARD' }]]);
    view.rerender(<TableVoiceControl {...props} bubble={stock} />);
    expect(heardLine).toHaveBeenCalledTimes(1);
  });

  it('tells which lines each person has only when that changes, and nothing about a bot or a blocked player', () => {
    const syncLines = jest.fn();
    jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, syncLines, blocked: new Set(['Mo']) });
    const _person = (playerId: string, changes: Partial<GamePlayer>): GamePlayer => ({ playerId, displayName: playerId, avatarId: 'avatar-3',
      seatIndex: 0, teamId: 1, cardCount: 3, isBot: false, isGuest: false, isCurrentTurn: false, ...changes });
    const customTaunts = { given: [{ text: 'Enjoy!', avatarId: 'avatar-3', audioUrl: clipUrl }], denied: [] };
    const _list = (leo: Partial<GamePlayer>) => [_person('Leo', leo), _person('Mo', {}), _person('Zoe', { isBot: true })];
    const view = render(<TableVoiceControl {..._props('SYNC')} players={_list({ customTaunts })} />);
    view.rerender(<TableVoiceControl {..._props('SYNC')} players={_list({ customTaunts: { ...customTaunts }, cardCount: 2 })} />);
    expect(syncLines.mock.calls).toEqual([[{ Leo: ['7c9e6679-7425-40de-944b-e07fc1f90ae7'] }]]);
    view.rerender(<TableVoiceControl {..._props('SYNC')} players={_list({})} />);
    view.rerender(<TableVoiceControl {..._props('SYNC')} players={_list({ cardCount: 1 })} />);
    expect(syncLines.mock.calls.slice(1)).toEqual([[{ Leo: [] }]]);
  });
});

describe('a custom line that leaves the player list', () => {
  const _line = (text: string, clip = text) => ({ text, avatarId: 'avatar-3', audioUrl: `https://media.test/${clip}.wav` });
  const first = _line('First!');
  const second = _line('Second!');
  const READ_MS = 2400;

  type TableProps = { lines?: (typeof first)[]; id?: string; reacting?: boolean; seat?: Partial<GamePlayer> } & Partial<Props>;

  function _player(playerId: string, avatarId: string, changes?: Partial<GamePlayer>): GamePlayer {
    return { playerId, displayName: playerId, avatarId, seatIndex: 0, teamId: 1, cardCount: 3,
      isBot: false, isGuest: false, isCurrentTurn: false, ...changes };
  }

  const moves = new Map<string, NonNullable<Props['move']>>();
  function _move(id: string) {
    if (!moves.has(id)) moves.set(id, { ..._ask('Ann', id, '4_d').move!, success: false });
    return moves.get(id)!;
  }

  function Table({ lines = [], id = 'turn-j', reacting = true, seat: changes, ...control }: TableProps) {
    const move = _move(id);
    const customTaunts = lines.length ? { given: [], denied: lines } : undefined;
    const players = [_player('Ann', 'avatar-1'), _player('Leo', 'avatar-3', { customTaunts, ...changes })];
    const reaction = useReactionBubble(reacting ? move : null, null, players, 6000);
    return <TableVoiceControl {..._props('ROOM')} {..._ask('Ann', id, '4_d')} move={move} players={players} botDelayMs={6000}
      bubble={reaction ?? (reacting ? null : _ask('Ann', id, '4_d').bubble!)} {...control} />;
  }

  const _reply = () => screen.queryByTestId('denied-speech-bubble-text');
  const _wait = async (ms: number) => { await act(async () => { jest.advanceTimersByTime(ms); }); await act(async () => {}); };
  const _end = async (index: number) => { await act(async () => { sources[index].onended?.(); }); };
  const _show = async (props: TableProps) => {
    const view = render(<Table {...props} />);
    await _wait(0);
    return view;
  };
  let table: HTMLElement;

  beforeEach(() => {
    jest.useFakeTimers();
    table = document.createElement('div');
    table.className = 'game-table-space';
    table.innerHTML = '<div data-player-id="Ann"></div><div data-player-id="Leo"></div>';
    table.append(seat);
    document.body.append(table);
  });
  afterEach(() => {
    table.remove();
    jest.useRealTimers();
  });

  it.each<[string, TableProps]>([
    ['it was the only one', { lines: [] }],
    ['another one stays', { lines: [second] }],
    ['a changed one takes its place', { lines: [_line('First!', 'new')] }],
    ['a bot takes the seat', { lines: [], seat: { isBot: true } }],
  ])('stops while it plays, and nothing replaces it for that move (%s)', async (_, after) => {
    // This move picks the first line from one line and from two.
    const id = 'turn-d';
    const lines = after.lines?.includes(second) ? [first, second] : [first];
    const view = await _show({ id, lines });
    expect(_clipLabels()).toEqual([first.audioUrl]);
    expect(_reply()).toHaveTextContent('First!');

    view.rerender(<Table id={id} {...after} />);
    expect(sources[0].stop).toHaveBeenCalledTimes(1);
    expect(_reply()).toBeNull();
    await _end(0);
    // Not even when it comes back in the middle of the move.
    view.rerender(<Table id={id} lines={lines} />);
    await _wait(0);
    expect(_reply()).toBeNull();
    await _wait(READ_MS);
    expect(_reply()).toBeNull();
    expect(sources).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['queued', 'still loading', 'queued past its reading time'])('never starts when it is %s, while the question goes on', async state => {
    const onReply = jest.fn();
    const view = await _show({ lines: [first], reacting: false, onReply });
    expect(sources).toHaveLength(1);
    let finish = () => {};
    if (state === 'still loading') {
      fetchMock.mockImplementationOnce((url: string) => new Promise(resolve => {
        finish = () => resolve({ ok: true, arrayBuffer: () => Uint8Array.from(Buffer.from(url)).buffer });
      }));
    }
    view.rerender(<Table lines={[first]} onReply={onReply} />);
    await _wait(0);
    if (state === 'queued past its reading time') await _wait(READ_MS);
    expect(fetchMock).toHaveBeenLastCalledWith(first.audioUrl);

    view.rerender(<Table onReply={onReply} />);
    await act(async () => { finish(); });
    expect(sources[0].stop).not.toHaveBeenCalled();
    expect(screen.getByTestId('ask-speech-bubble')).toBeVisible();
    await _end(0);
    await _wait(READ_MS);
    expect(_reply()).toBeNull();
    expect(sources).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onReply).not.toHaveBeenCalled();
  });

  it('gets no other reply after it when it had just ended', async () => {
    const view = await _show({ lines: [first] });
    await _wait(1000);
    await _end(0);
    expect(_reply()).toHaveTextContent('First!');
    view.rerender(<Table />);
    expect(_reply()).toBeNull();
    await _wait(READ_MS);
    expect(_reply()).toBeNull();
    expect(sources).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['muted', 'volume', 'locked', 'hidden', 'batch'])('takes its text away when no clip plays (%s)', async reason => {
    if (reason === 'volume') soundManager.volume = 0;
    if (reason === 'locked') jest.mocked(getTableAudioContext).mockReturnValue(null);
    if (reason === 'hidden') jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const props = { muted: reason === 'muted', isBatch: reason === 'batch' };
    const view = await _show({ lines: [first], ...props });
    expect(_reply()).toHaveTextContent('First!');
    view.rerender(<Table {...props} />);
    expect(_reply()).toBeNull();
    await _wait(100);
    expect(_reply()).toBeNull();
    expect(sources).toHaveLength(0);
  });

  it.each([1, 0])('plays on through a new list that still has it (volume %i)', async volume => {
    soundManager.volume = volume;
    // Each of these moves would pick something else from the shorter list.
    for (const [id, line, other] of [['turn-e', second, first], ['turn-k', first, second]] as const) {
      const view = await _show({ id, lines: [first, second] });
      const playing = sources.length;
      expect(_reply()).toHaveTextContent(line.text);
      const text = _reply()!.textContent;
      for (const lines of [[first, second], [line], [_line(other.text, 'new'), line]]) {
        view.rerender(<Table id={id} lines={lines.map(item => ({ ...item }))} seat={{ cardCount: 1, isCurrentTurn: true }} />);
        await _wait(10);
        expect(_reply()?.textContent).toBe(text);
      }
      if (volume) {
        expect(sources.at(-1)!.buffer?.label).toBe(line.audioUrl);
        expect(sources.at(-1)!.stop).not.toHaveBeenCalled();
        await _end(playing - 1);
      }
      expect(sources).toHaveLength(playing);
      view.unmount();
    }
  });

  it.each([['turn-a', [first], []], ['turn-j', [], [first]]])('leaves a game line alone when the lines change (%s)', async (id, before, after) => {
    const view = await _show({ id, lines: before });
    const text = _reply()!.textContent;
    expect(_clipLabels()).toEqual([expect.stringContaining('/sounds/table/en/frog/deny/')]);
    view.rerender(<Table id={id} lines={after} />);
    await _wait(100);
    expect(_reply()?.textContent).toBe(text);
    expect(sources[0].stop).not.toHaveBeenCalled();
    await _end(0);
    expect(_reply()?.textContent).toBe(text);
    expect(sources).toHaveLength(1);
  });

  it('leaves the next reply to a line that is still there', async () => {
    const view = await _show({ lines: [first] });
    view.rerender(<Table />);
    await _end(0);
    await _wait(READ_MS);
    view.rerender(<Table id="turn-a" />);
    await _wait(0);
    expect(_clipLabels()).toEqual([first.audioUrl, expect.stringContaining('/sounds/table/en/frog/deny/')]);
    expect(replies.frog.denied).toContain(_reply()!.textContent);
    await _end(1);
    await _wait(READ_MS);
    view.rerender(<Table id="turn-d" lines={[second]} />);
    await _wait(0);
    expect(_clipLabels().at(-1)).toBe(second.audioUrl);
    expect(_reply()).toHaveTextContent('Second!');
  });
});

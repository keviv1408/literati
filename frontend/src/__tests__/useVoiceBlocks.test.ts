/**
 * @jest-environment jsdom
 */

import type { DailyParticipantsObject } from '@daily-co/daily-js';
import { act, fireEvent, renderHook, screen } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { GuestProvider } from '@/contexts/GuestContext';
import * as Safety from '@/contexts/SafetyContext';
import { useDailyVoice } from '@/hooks/useDailyVoice';
import { VOICE_BLOCK_CONFIRM_MS, whoStillHears } from '@/hooks/useVoiceBlocks';
import { saveGuestSession } from '@/lib/guestSession';

const ME = 'me';
type Limit = boolean | { audio?: boolean; video?: boolean };
type Person = { user_id: string; session_id: string; local: boolean; permissions?: object; tracks: { audio: object } };

const mockListeners = new Map<string, (event?: object) => void>();
let people: Record<string, Person> = {};
/** What Daily counts. Undefined means the same as it lists. */
let present: number | undefined;
let micOn = false;
const mockCall = {
  on: (event: string, listener: (event?: object) => void) => mockListeners.set(event, listener),
  startCamera: jest.fn(),
  join: jest.fn(),
  destroy: jest.fn(),
  setLocalAudio: jest.fn(),
  participants: () => ({ ...people }),
  participantCounts: jest.fn(() => ({ present: present ?? Object.keys(people).length, hidden: 0 })),
};
const mockJoinRoomVoice = jest.fn();
const mockSendAsGuest = jest.fn();

jest.mock('@/contexts/AccountContext', () => ({ useAccount: () => ({ session: null, loading: false, displayName: null }) }));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  joinRoomVoice: (...args: unknown[]) => mockJoinRoomVoice(...args),
  sendAsGuest: () => mockSendAsGuest(),
}));
jest.mock('@daily-co/daily-js', () => ({ __esModule: true, default: { createCallObject: () => mockCall } }));

/** Someone in the call. `limit` is what Daily says about hearing me, undefined when it says nothing. */
function _person(id: string, limit?: Limit): Person {
  return {
    user_id: id, session_id: `s-${id}`, local: false, tracks: { audio: { state: 'playable' } },
    permissions: { canReceive: { base: true, ...(limit !== undefined && { byUserId: { [ME]: limit } }) } },
  };
}
const _emit = (event: string) => act(() => mockListeners.get(event)?.());
function _arrive(id: string, limit?: Limit) {
  people[`s-${id}`] = _person(id, limit);
  _emit('participant-joined');
}
function _update(id: string, limit?: Limit) {
  people[`s-${id}`] = _person(id, limit);
  _emit('participant-updated');
}
function _leave(id: string) {
  delete people[`s-${id}`];
  _emit('participant-left');
}
function _count(count: number) {
  present = count;
  _emit('participant-counts-updated');
}
const _pass = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
function _expectNoTimers() {
  // An async `act` leaves a timer of its own that is due at once.
  act(() => { jest.advanceTimersByTime(0); });
  expect(jest.getTimerCount()).toBe(0);
}

let blocked: string[] = [];
let failed: string[] = [];
let safety: jest.SpyInstance;
const options = { roomCode: 'ABC123', bearerToken: 'token', isGuest: false, canJoin: true };
const _render = () => renderHook(() => useDailyVoice(options));
let voice: ReturnType<typeof _render>;
const _now = () => voice.result.current;
function _block(...ids: string[]) {
  blocked = ids;
  failed = failed.filter(id => !ids.includes(id));
  voice.rerender();
}
/** The server did not save these blocks, so the marks are taken back in the same update. */
function _fail(...ids: string[]) {
  blocked = blocked.filter(id => !ids.includes(id));
  failed = ids;
  voice.rerender();
}
function _unblock(id: string) {
  blocked = blocked.filter(other => other !== id);
  failed = failed.filter(other => other !== id);
  voice.rerender();
}
const _join = () => act(async () => { await _now().joinVoice(); });
const MESSAGE = "We turned voice off because we couldn't confirm the block.";

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockListeners.clear();
  people = { local: { user_id: ME, session_id: 's-me', local: true, tracks: { audio: { state: 'playable' } } } };
  present = undefined;
  micOn = false;
  blocked = [];
  failed = [];
  mockSendAsGuest.mockReset().mockReturnValue(new Promise(() => {}));
  mockCall.startCamera.mockImplementation(async () => {
    micOn = true;
    people.local.tracks = { audio: { state: 'playable' } };
  });
  mockCall.join.mockResolvedValue(undefined);
  mockCall.destroy.mockResolvedValue(undefined);
  mockCall.setLocalAudio.mockImplementation((isOn: boolean) => {
    micOn = isOn;
    people.local.tracks = { audio: { state: isOn ? 'playable' : 'off' } };
  });
  mockJoinRoomVoice.mockResolvedValue({ roomUrl: 'https://example.daily.co/room', meetingToken: 'meeting-token' });
  safety = jest.spyOn(Safety, 'useSafety');
  const sets = new Map<string[], ReadonlySet<string>>();
  const _set = (ids: string[]) => sets.get(ids) ?? sets.set(ids, new Set(ids)).get(ids)!;
  safety.mockImplementation(() => ({ ...Safety.NO_SAFETY_STEPS, blocked: _set(blocked), failedBlocks: _set(failed) }));
});
afterEach(() => {
  voice?.unmount();
  safety.mockRestore();
  jest.useRealTimers();
});

describe('whoStillHears', () => {
  const _ask = (person: Partial<Person>, ids = ['kim']) => whoStillHears(
    { local: people.local, 's-kim': { ..._person('kim'), ...person } } as unknown as DailyParticipantsObject, ME, new Set(ids));

  it.each<[string, Limit | undefined, string[]]>([
    ['no limit', undefined, ['kim']],
    ['false', false, []],
    ['no audio', { audio: false }, []],
    ['no video', { video: false }, ['kim']],
    ['audio', { audio: true }, ['kim']],
    ['true', true, ['kim']],
  ])('reads %s', (_name, limit, heard) => {
    expect(_ask(_person('kim', limit))).toEqual(heard);
  });

  it.each([
    ['no permissions', undefined], ['no canReceive', {}], ['a limit on someone else', { canReceive: { base: true, byUserId: { lee: false } } }],
  ])('counts %s as hearing', (_name, permissions) => {
    expect(_ask({ permissions })).toEqual(['kim']);
  });

  it('leaves out people who are not blocked, blocked people who are not here, and me', () => {
    expect(_ask({}, ['lee', ME])).toEqual([]);
  });
});

describe('blocking during a call', () => {
  beforeEach(async () => {
    voice = _render();
    await _join();
    _arrive('kim');
    _arrive('lee');
    mockCall.setLocalAudio.mockClear();
  });

  it('turns the mic off at once and back on when the call shows the limit', async () => {
    _block('kim');
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    expect(_now()).toMatchObject({ isMicOn: true, isJoined: true, error: null });
    expect(_now().getSeatState(ME)?.muted).toBe(true);
    await _pass(1_400);
    _update('lee');
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false], [true]]);
    expect(_now().getSeatState(ME)?.muted).toBe(false);
    await _pass(60_000);
    expect(_now()).toMatchObject({ isJoined: true, error: null });
    _expectNoTimers();
  });

  it('goes by the permissions, not by the audio that stops a moment earlier', () => {
    _block('kim');
    people['s-kim'].tracks = { audio: { state: 'off', off: { byCanReceivePermission: true } } };
    _emit('participant-updated');
    expect(micOn).toBe(false);
  });

  it('takes a tap on the mic as the choice for later and leaves the mic off', () => {
    _block('kim');
    act(() => _now().toggleMic());
    expect(_now().isMicOn).toBe(false);
    _update('kim', false);
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    act(() => _now().toggleMic());
    expect(micOn).toBe(true);
  });

  it('lets a muted player unmute for later', () => {
    act(() => _now().toggleMic());
    _block('kim');
    act(() => _now().toggleMic());
    expect(_now().isMicOn).toBe(true);
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(micOn).toBe(true);
  });

  it('leaves once after five seconds, however many updates come in, and says why', async () => {
    _block('kim');
    for (let second = 1; second < 5; second++) {
      await _pass(1_000);
      _update('lee');
    }
    await _pass(999);
    expect(mockCall.destroy).not.toHaveBeenCalled();
    await _pass(1);
    expect(mockCall.destroy).toHaveBeenCalledTimes(1);
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    expect(_now()).toMatchObject({ isJoined: false, isJoining: false, isLeaving: false, canJoin: true, error: MESSAGE });
    _update('kim', false);
    _block();
    await _pass(60_000);
    expect(mockCall.destroy).toHaveBeenCalledTimes(1);
    expect(mockCall.setLocalAudio).toHaveBeenCalledTimes(1);
    expect(_now().error).toBe(MESSAGE);
  });

  it('ends the wait when the blocked person leaves', async () => {
    _block('kim');
    await _pass(3_000);
    _leave('kim');
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('waits for both of two blocked people', async () => {
    _block('kim', 'lee');
    _update('kim', false);
    expect(micOn).toBe(false);
    _update('lee', false);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('ends the wait on an unblock, and a new block gets a new five seconds', async () => {
    _block('kim');
    await _pass(4_000);
    _block();
    expect(micOn).toBe(true);
    _expectNoTimers();
    _block('kim');
    expect(micOn).toBe(false);
    await _pass(VOICE_BLOCK_CONFIRM_MS - 1);
    expect(_now().isJoined).toBe(true);
    await _pass(1);
    expect(_now().isJoined).toBe(false);
  });

  it('does nothing for a blocked person who is not in the call', () => {
    _block('sam');
    expect(mockCall.setLocalAudio).not.toHaveBeenCalled();
    _expectNoTimers();
  });

  it.each([
    ['leaves', () => act(async () => { await _now().leaveVoice(); })],
    ['closes the page', () => act(async () => { voice.unmount(); })],
  ])('ends the wait when the player %s', async (_name, leave) => {
    _block('kim');
    await leave();
    _expectNoTimers();
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  });

  it('turns the mic off again when the call has it on during the wait', () => {
    _block('kim');
    people.local.tracks = { audio: { state: 'playable' } };
    _update('lee');
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false], [false]]);
    _update('lee');
    expect(mockCall.setLocalAudio).toHaveBeenCalledTimes(2);
  });

  it('waits on, without a new five seconds, while the call loses its list and gets it back', async () => {
    _block('kim');
    await _pass(3_000);
    present = 3;
    _leave('kim');
    _leave('lee');
    expect(micOn).toBe(false);
    await _pass(1_000);
    _arrive('kim');
    _arrive('lee');
    expect(micOn).toBe(false);
    await _pass(999);
    expect(_now().isJoined).toBe(true);
    await _pass(1);
    expect(_now()).toMatchObject({ isJoined: false, error: MESSAGE });
  });

  it('turns the mic off while the list is short of the count, also after a confirmed block', () => {
    _block('kim');
    _update('kim', false);
    expect(micOn).toBe(true);
    present = 3;
    _leave('kim');
    expect(micOn).toBe(false);
    _arrive('kim', false);
    expect(micOn).toBe(true);
    _leave('lee');
    expect(micOn).toBe(false);
    _count(2);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('leaves when the mic cannot be turned off', async () => {
    mockCall.setLocalAudio.mockImplementationOnce(() => { throw new Error('No'); });
    await act(async () => _block('kim'));
    expect(mockCall.destroy).toHaveBeenCalledTimes(1);
    expect(_now()).toMatchObject({ isJoined: false, participantCount: 0 });
    _expectNoTimers();
  });

  it('holds for a blocked person who joins later without a limit', () => {
    _block('sam');
    _arrive('sam');
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    _update('sam', false);
    expect(micOn).toBe(true);
  });

  it('notices nothing when that person joins with the limit already there', () => {
    _block('sam');
    _arrive('sam', false);
    expect(mockCall.setLocalAudio).not.toHaveBeenCalled();
  });
});

describe('a block the server did not save', () => {
  beforeEach(async () => {
    voice = _render();
    await _join();
    _arrive('kim');
    _arrive('lee');
    mockCall.setLocalAudio.mockClear();
  });

  it('counts as one that cannot be confirmed, and is forgotten after the call', async () => {
    _block('kim');
    await _pass(2_000);
    _fail('kim');
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    expect(_now().getSeatState(ME)?.muted).toBe(true);
    await _pass(2_999);
    expect(_now().isJoined).toBe(true);
    await _pass(1);
    expect(_now()).toMatchObject({ isJoined: false, error: MESSAGE });
    await _join();
    expect(_now()).toMatchObject({ isJoined: true, isMicOn: true, error: null });
    expect(micOn).toBe(true);
    blocked = ['lee'];
    voice.rerender();
    expect(micOn).toBe(false);
    _update('lee', false);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('counts on while someone else is blocked and confirmed', () => {
    _block('kim');
    _fail('kim');
    blocked = ['lee'];
    voice.rerender();
    _update('lee', false);
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(micOn).toBe(true);
  });

  it('stops counting once a second try is confirmed', () => {
    _block('kim');
    _fail('kim');
    _block('kim');
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('stops counting when the person leaves, also when they come back', () => {
    _block('kim');
    _fail('kim');
    _leave('kim');
    expect(micOn).toBe(true);
    _arrive('kim');
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('stops counting on an unblock', () => {
    _block('kim');
    _fail('kim');
    _unblock('kim');
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('leaves the other holds alone', () => {
    _block('kim', 'lee');
    _fail('kim');
    _update('lee', false);
    expect(micOn).toBe(false);
    _leave('kim');
    expect(micOn).toBe(true);
  });

  it('does not count for someone who is not in the call, also when they join later', () => {
    _block('sam');
    _fail('sam');
    _arrive('sam');
    expect(mockCall.setLocalAudio).not.toHaveBeenCalled();
    _expectNoTimers();
  });

  it('does not count once the call showed the limit', () => {
    _block('kim');
    _update('kim', false);
    _fail('kim');
    _update('kim');
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false], [true]]);
    _expectNoTimers();
  });

  it('counts while the call has lost its list', () => {
    _block('kim');
    present = 3;
    _leave('kim');
    _leave('lee');
    _fail('kim');
    _arrive('lee');
    expect(micOn).toBe(false);
    _arrive('kim');
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(micOn).toBe(true);
  });

  it('does not count in a call after the one it was made in, but a new one does', async () => {
    _block('kim');
    await act(async () => { await _now().leaveVoice(); });
    await _join();
    expect(micOn).toBe(false);
    _fail('kim');
    expect(micOn).toBe(true);
    _block('kim');
    _fail('kim');
    expect(micOn).toBe(false);
  });

  it('does not touch the next call when it fails between two calls', async () => {
    _block('kim');
    await act(async () => { await _now().leaveVoice(); });
    _fail('kim');
    await _join();
    expect(micOn).toBe(true);
    _expectNoTimers();
  });
});

describe('joining after a block', () => {
  let micAtJoin: boolean | undefined;
  beforeEach(() => {
    blocked = ['kim'];
    micAtJoin = undefined;
    mockCall.join.mockImplementation(async () => { micAtJoin = micOn; });
    voice = _render();
  });

  it('starts with the mic off and turns it on with the first check that passes', async () => {
    await _join();
    expect(mockCall.startCamera).toHaveBeenCalledTimes(1);
    expect(micAtJoin).toBe(false);
    expect(micOn).toBe(false);
    expect(_now()).toMatchObject({ isJoined: true, isMicOn: true });
    present = 2;
    _arrive('kim', false);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('turns it on after one second when nobody else is there', async () => {
    await _join();
    await _pass(999);
    expect(micOn).toBe(false);
    await _pass(1);
    expect(micOn).toBe(true);
    expect(_now()).toMatchObject({ isJoined: true, error: null });
    _expectNoTimers();
  });

  it('ends that second when the player leaves', async () => {
    await _join();
    await act(async () => { await _now().leaveVoice(); });
    _expectNoTimers();
    expect(micOn).toBe(false);
  });

  it('waits for everyone in the call to be listed', async () => {
    present = 3;
    await _join();
    _arrive('lee');
    expect(micOn).toBe(false);
    _arrive('kim');
    expect(micOn).toBe(false);
    await _pass(1_000);
    expect(micOn).toBe(false);
    _update('kim', false);
    expect(micOn).toBe(true);
  });

  it('keeps the mic off past the second until the count and the list agree', async () => {
    present = 5;
    await _join();
    _arrive('kim', false);
    await _pass(1_000);
    expect(micOn).toBe(false);
    _count(2);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('does not trust a list that is there before the count', async () => {
    present = 0;
    await _join();
    _arrive('lee');
    expect(micOn).toBe(false);
    _count(2);
    expect(micOn).toBe(true);
    _expectNoTimers();
  });

  it('leaves after five seconds when someone who is counted is never listed', async () => {
    present = 2;
    await _join();
    await _pass(VOICE_BLOCK_CONFIRM_MS - 1);
    expect(micOn).toBe(false);
    expect(_now().isJoined).toBe(true);
    await _pass(1);
    expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
    expect(_now()).toMatchObject({ isJoined: false, error: MESSAGE });
  });

  it('counts the five seconds from the join, not from the start of a slow one', async () => {
    mockJoinRoomVoice.mockImplementationOnce(() => new Promise(resolve => {
      setTimeout(() => resolve({ roomUrl: 'https://example.daily.co/room', meetingToken: 'meeting-token' }), 6_000);
    }));
    await act(async () => { void _now().joinVoice(); });
    await _pass(6_000);
    expect(_now()).toMatchObject({ isJoined: true, error: null });
  });

  it('turns the mic off again when the join turned it on', async () => {
    mockCall.join.mockImplementationOnce(async () => {
      micOn = true;
      people.local.tracks = { audio: { state: 'playable' } };
    });
    await _join();
    expect(micOn).toBe(false);
  });

  it('leaves after five seconds, and a new join gets the same check and a new five seconds', async () => {
    await _join();
    _arrive('kim');
    await _pass(VOICE_BLOCK_CONFIRM_MS);
    expect(_now()).toMatchObject({ isJoined: false, error: MESSAGE });
    delete people['s-kim'];
    await _join();
    expect(_now()).toMatchObject({ isJoined: true, error: null });
    expect(micOn).toBe(false);
    _arrive('kim');
    await _pass(VOICE_BLOCK_CONFIRM_MS - 1);
    expect(_now().isJoined).toBe(true);
    await _pass(1);
    expect(_now()).toMatchObject({ isJoined: false, error: MESSAGE });
    expect(mockCall.destroy).toHaveBeenCalledTimes(2);
  });

  it('turns the mic on when the block is taken back meanwhile', async () => {
    await _join();
    _block();
    expect(micOn).toBe(true);
    _expectNoTimers();
    _block('kim');
    expect(micOn).toBe(true);
  });
});

it.each(['startCamera', 'join'] as const)('joins with the mic off after a block during %s', async step => {
  let finish!: () => void;
  mockCall[step].mockImplementationOnce(() => new Promise<void>(resolve => { finish = () => { micOn ||= step === 'startCamera'; resolve(); }; }));
  voice = _render();
  let joining!: Promise<void>;
  await act(async () => { joining = _now().joinVoice(); });
  _block('kim');
  // Before the camera step is over, Daily would not take it.
  expect(mockCall.setLocalAudio).toHaveBeenCalledTimes(step === 'join' ? 1 : 0);
  await act(async () => { finish(); await joining; });
  expect(micOn).toBe(false);
  _arrive('kim', false);
  expect(micOn).toBe(true);
  expect(_now().isMicOn).toBe(true);
});

it('neither touches the mic nor waits for someone who has blocked nobody', async () => {
  voice = _render();
  await _join();
  _arrive('kim');
  _update('kim');
  _leave('kim');
  expect(mockCall.setLocalAudio).not.toHaveBeenCalled();
  expect(mockCall.participantCounts).not.toHaveBeenCalled();
  _expectNoTimers();
});

it('turns the mic off with the press on Block, and not on when the server does not save it', async () => {
  let fail!: () => void;
  mockSendAsGuest.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = () => reject(new Error('Broken')); }));
  safety.mockRestore();
  saveGuestSession('Ada');
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(GuestProvider, null, createElement(Safety.SafetyProvider, null, children));
  const app = renderHook(() => ({ voice: useDailyVoice(options), safety: Safety.useSafety() }), { wrapper });
  await act(async () => { await app.result.current.voice.joinVoice(); });
  _arrive('kim');
  act(() => { void app.result.current.safety.block({ playerId: 'kim', name: 'Kim', roomCode: 'ABC123' }); });
  expect(mockCall.setLocalAudio).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Block' }));
  expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
  await act(async () => fail());
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't block Kim. Try again.");
  expect(app.result.current.safety.blocked.size).toBe(0);
  expect(mockCall.setLocalAudio.mock.calls).toEqual([[false]]);
  await _pass(VOICE_BLOCK_CONFIRM_MS);
  expect(app.result.current.voice).toMatchObject({ isJoined: false, error: MESSAGE });
  app.unmount();
});

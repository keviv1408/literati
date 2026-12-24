/**
 * @jest-environment jsdom
 */

import { act, renderHook } from '@testing-library/react';
import * as Safety from '@/contexts/SafetyContext';
import { useDailyVoice } from '@/hooks/useDailyVoice';
import { ApiError } from '@/lib/api';

const mockJoinRoomVoice = jest.fn();
const mockGetUserMedia = jest.fn();
const mockListeners = new Map<string, (event?: object) => void>();
const mockCall = {
  on: (event: string, listener: (event?: object) => void) => mockListeners.set(event, listener),
  startCamera: jest.fn(),
  join: jest.fn(),
  destroy: jest.fn(),
  setLocalAudio: jest.fn(),
  participants: jest.fn(),
  participantCounts: () => ({ present: 0, hidden: 0 }),
};
const mockCreateCallObject = jest.fn(() => mockCall);

jest.mock('@/lib/api', () => ({
  ApiError: jest.requireActual('@/lib/api').ApiError,
  joinRoomVoice: (...args: unknown[]) => mockJoinRoomVoice(...args),
}));

jest.mock('@daily-co/daily-js', () => ({
  __esModule: true,
  default: { createCallObject: (...args: []) => mockCreateCallObject(...args) },
}));

const options = { roomCode: 'ABC123', bearerToken: 'bearer-token', isGuest: false, canJoin: true };
const credentials = { roomUrl: 'https://example.daily.co/room-abc123', meetingToken: 'meeting-token' };

function _participants(state: string) {
  return { local: { user_id: 'me', session_id: 's', local: true, tracks: { audio: { state } } } };
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: mockGetUserMedia } });
  mockListeners.clear();
  mockCall.startCamera.mockResolvedValue({ camera: {}, mic: {}, speaker: {} });
  mockJoinRoomVoice.mockResolvedValue(credentials);
  mockCall.join.mockResolvedValue(undefined);
  mockCall.destroy.mockResolvedValue(undefined);
  mockCall.participants.mockReturnValue(_participants('playable'));
});

it.each([
  [429, 'Voice allowance exhausted', 'Literati has used all its voice minutes for this month. You can still play. Voice chat returns next month.'],
  [403, 'Forbidden', 'Voice is only available to players in this room.'],
  [409, 'Voice unavailable', 'Voice is only available while this game is active.'],
  [500, 'Failed to join voice', 'Could not create a voice session right now.'],
] as const)('returns the public reason for a %i voice rejection', async (status, error, message) => {
  mockJoinRoomVoice.mockRejectedValueOnce(new ApiError(status, error, { error, message }));
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(result.current.error).toBe(message);
  expect(mockCall.join).not.toHaveBeenCalled();
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
});

it.each([{ isGuest: true }, { canJoin: false }, { bearerToken: null }])('blocks an ineligible join %j', async changes => {
  const { result } = renderHook(() => useDailyVoice({ ...options, ...changes }));
  expect(result.current.canJoin).toBe(false);
  await act(() => result.current.joinVoice());
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  expect(mockCreateCallObject).not.toHaveBeenCalled();
});

it('has Daily open the microphone, and waits for it before requesting voice minutes', async () => {
  let grant!: () => void;
  mockCall.startCamera.mockImplementationOnce(() => new Promise<void>(resolve => { grant = resolve; }));
  const { result } = renderHook(() => useDailyVoice(options));
  let joining!: Promise<void>;
  await act(async () => { joining = result.current.joinVoice(); });
  // Daily restarts a microphone that an iPhone pauses only when it opened that microphone.
  expect(mockCreateCallObject).toHaveBeenCalledWith(expect.objectContaining({ audioSource: true }));
  expect(mockCall.startCamera).toHaveBeenCalledTimes(1);
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  await act(async () => { grant(); await joining; });
  expect(mockJoinRoomVoice).toHaveBeenCalledTimes(1);
  expect(mockGetUserMedia).not.toHaveBeenCalled();
  expect(result.current.isJoined).toBe(true);
});

it('joins once on tap with the mic on, reflects track changes, and destroys the call on leave', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  expect(mockCall.startCamera).not.toHaveBeenCalled();
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  await act(async () => { await Promise.all([result.current.joinVoice(), result.current.joinVoice()]); });
  expect(mockJoinRoomVoice).toHaveBeenCalledTimes(1);
  expect(mockCall.startCamera).toHaveBeenCalledTimes(1);
  expect(mockCreateCallObject).toHaveBeenCalledWith(expect.objectContaining({ startAudioOff: false, videoSource: false }));
  expect(mockCall.join).toHaveBeenCalledWith({ url: credentials.roomUrl, token: credentials.meetingToken });
  expect(result.current.isMicOn).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenCalledWith(false);
  mockCall.participants.mockReturnValue(_participants('off'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.getSeatState('me')?.muted).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenCalledWith(true);
  expect(result.current.isMicOn).toBe(true);
  mockCall.participants.mockReturnValue(_participants('playable'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.isMicOn).toBe(true);
  await act(() => result.current.leaveVoice());
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(result.current.getSeatState('me')).toBeNull();
  expect(result.current.isJoined).toBe(false);
});

it.each(['loading', 'interrupted'])('can mute during %s and keeps the choice across delayed transport events', async state => {
  mockCall.participants.mockReturnValue(_participants(state));
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(result.current.isMicOn).toBe(true);
  mockCall.participants.mockReturnValue({});
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.isMicOn).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenLastCalledWith(false);
  mockCall.participants.mockReturnValue(_participants('playable'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.isMicOn).toBe(false);
  expect(result.current.getSeatState('me')?.muted).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenLastCalledWith(true);
  mockCall.participants.mockReturnValue(_participants('off'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.isMicOn).toBe(true);
  expect(result.current.getSeatState('me')?.muted).toBe(false);
});

it('shows the seat muted while the phone pauses the microphone, and keeps the call', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(result.current.getSeatState('me')?.muted).toBe(false);
  mockCall.participants.mockReturnValue(_participants('interrupted'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.getSeatState('me')?.muted).toBe(true);
  expect(result.current.isJoined).toBe(true);
  mockCall.participants.mockReturnValue(_participants('playable'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.getSeatState('me')?.muted).toBe(false);
});

it('opens a new microphone when the player unmutes one that the phone paused', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  act(() => result.current.toggleMic());
  const paused = _participants('off');
  mockCall.participants.mockReturnValue({ local: { ...paused.local, tracks: { audio: { state: 'off', persistentTrack: { muted: true } } } } });
  mockCall.setLocalAudio.mockClear();
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio.mock.calls).toEqual([[false, { forceDiscardTrack: true }], [true]]);
  expect(result.current.isMicOn).toBe(true);
});

it('starts the local seat muted when Daily joins with the microphone off', async () => {
  mockCall.participants.mockReturnValue(_participants('off'));
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(result.current.isMicOn).toBe(false);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenLastCalledWith(true);
});

it.each([true, false])('requests no allowance when microphone access is denied (error event: %s)', async sendsEvent => {
  mockCall.startCamera.mockImplementationOnce(async () => {
    mockCall.participants.mockReturnValue(_participants('blocked'));
    if (sendsEvent) mockListeners.get('camera-error')?.({ errorMsg: { errorMsg: 'Permission denied' } });
  });
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(result.current.isJoined).toBe(false);
  expect(result.current.isMicOn).toBe(false);
  expect(result.current.error).toMatch(/microphone.*permissions/i);
});

it('never opens the microphone when the player leaves while the voice library loads', async () => {
  const { result, unmount } = renderHook(() => useDailyVoice(options));
  let joining!: Promise<void>;
  act(() => { joining = result.current.joinVoice(); });
  unmount();
  await act(async () => { await joining; });
  expect(mockCreateCallObject).not.toHaveBeenCalled();
});

it('destroys the call and never requests a token when the player leaves with the microphone prompt open', async () => {
  let grant!: () => void;
  mockCall.startCamera.mockImplementationOnce(() => new Promise<void>(resolve => { grant = resolve; }));
  const { result, unmount } = renderHook(() => useDailyVoice(options));
  let joining!: Promise<void>;
  await act(async () => { joining = result.current.joinVoice(); });
  unmount();
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  await act(async () => { grant(); await joining; });
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
});

it('aborts a pending token request and never joins the call after leaving the game', async () => {
  let grantToken!: (credentials: object) => void;
  mockJoinRoomVoice.mockImplementationOnce(() => new Promise(resolve => { grantToken = resolve; }));
  const { result, unmount } = renderHook(() => useDailyVoice(options));
  let joining!: Promise<void>;
  await act(async () => { joining = result.current.joinVoice(); });
  unmount();
  expect(mockJoinRoomVoice.mock.calls[0][2].aborted).toBe(true);
  await act(async () => { grantToken(credentials); await joining; });
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(mockCall.join).not.toHaveBeenCalled();
});

it('destroys a pending Daily join if the room changes and ignores its late events', async () => {
  let finish!: () => void;
  mockCall.join.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook(roomCode => useDailyVoice({ ...options, roomCode }), { initialProps: 'ABC123' });
  let joining!: Promise<void>;
  await act(async () => { joining = result.current.joinVoice(); });
  expect(mockCall.join).toHaveBeenCalled();
  rerender('DEF456');
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  await act(async () => { mockListeners.get('participant-updated')?.(); finish(); await joining; });
  expect(result.current.isJoined).toBe(false);
  expect(result.current.isMicOn).toBe(false);
});

it('cleans up permission failures even when Daily allows a listen-only join', async () => {
  mockCall.join.mockImplementationOnce(async () => { mockListeners.get('camera-error')?.({ errorMsg: { audioOk: false } }); });
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(result.current.error).toMatch(/microphone.*permissions/i);
  expect(result.current.isJoined).toBe(false);
  expect(result.current.isMicOn).toBe(false);
  expect(result.current.remoteAudioParticipants).toEqual([]);
});

it('destroys the active call on pagehide', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(result.current.isJoined).toBe(false);
});

it('shows a player whose voice Daily keeps back like one who says nothing', async () => {
  const kim = { user_id: 'kim', session_id: 's-kim', local: false, tracks: { audio: { state: 'off', off: { byCanReceivePermission: true } } } };
  mockCall.participants.mockReturnValue({ ..._participants('playable'), 's-kim': kim });
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  act(() => mockListeners.get('active-speaker-change')?.({ activeSpeaker: { peerId: 's-kim' } }));
  expect(result.current.getSeatState('kim')).toEqual({ connected: true, muted: false, speaking: false, local: false });
  expect(result.current.activeSpeakerId).toBeNull();
  mockCall.participants.mockReturnValue({ ..._participants('playable'), 's-kim': { ...kim, tracks: { audio: { state: 'off', off: { byUser: true } } } } });
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.getSeatState('kim')?.muted).toBe(true);
});

it('opens a new microphone after a block when the phone paused the old one meanwhile', async () => {
  const blocked = new Set(['kim']);
  const kim = (byUserId?: object) => ({ user_id: 'kim', session_id: 's-kim', local: false,
    permissions: { canReceive: { base: true, byUserId } }, tracks: { audio: { state: 'playable' } } });
  const { local } = _participants('off');
  const paused = { local: { ...local, tracks: { audio: { state: 'off', persistentTrack: { muted: true } } } } };
  const safety = jest.spyOn(Safety, 'useSafety').mockReturnValue(Safety.NO_SAFETY_STEPS);
  const { result, rerender } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  mockCall.participants.mockReturnValue({ ..._participants('playable'), 's-kim': kim() });
  safety.mockReturnValue({ ...Safety.NO_SAFETY_STEPS, blocked });
  rerender();
  mockCall.participants.mockReturnValue({ ...paused, 's-kim': kim({ me: false }) });
  act(() => mockListeners.get('participant-updated')?.());
  expect(mockCall.setLocalAudio.mock.calls).toEqual([[false], [false, { forceDiscardTrack: true }], [true]]);
  safety.mockRestore();
});

describe('when voice is off for this player', () => {
  const explainVoiceOff = jest.fn();
  let safety: jest.SpyInstance;
  const _known = (isKnown: boolean) => safety.mockReturnValue({
    ...Safety.NO_SAFETY_STEPS, explainVoiceOff, restrictionOn: () => isKnown ? { kind: 'voice', until: null } : null,
  });
  beforeEach(() => { safety = jest.spyOn(Safety, 'useSafety'); });
  afterEach(() => safety.mockRestore());

  it('opens no microphone and says why', async () => {
    _known(true);
    explainVoiceOff.mockResolvedValueOnce(true);
    const { result } = renderHook(() => useDailyVoice(options));
    await act(() => result.current.joinVoice());
    expect(explainVoiceOff).toHaveBeenCalledTimes(1);
    expect(mockCreateCallObject).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ error: null, isJoining: false });
  });

  it('joins when it is back on by now', async () => {
    _known(true);
    explainVoiceOff.mockResolvedValue(false);
    const { result } = renderHook(() => useDailyVoice(options));
    await act(async () => { await Promise.all([result.current.joinVoice(), result.current.joinVoice()]); });
    expect(mockCreateCallObject).toHaveBeenCalledTimes(1);
    expect(result.current.isJoined).toBe(true);
  });

  it.each([[true, null], [false, 'Voice unavailable']])('ends the call on a refusal, explained: %s', async (isExplained, error) => {
    _known(false);
    explainVoiceOff.mockResolvedValueOnce(isExplained);
    mockJoinRoomVoice.mockRejectedValueOnce(new ApiError(403, 'Server text', { error: 'Server text', code: 'voice_off' }));
    const { result } = renderHook(() => useDailyVoice(options));
    await act(() => result.current.joinVoice());
    expect(mockCall.destroy).toHaveBeenCalledTimes(1);
    expect(explainVoiceOff).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ error, isJoined: false, isJoining: false });
  });
});

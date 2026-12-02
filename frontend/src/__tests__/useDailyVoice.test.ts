/**
 * @jest-environment jsdom
 */

import { act, renderHook } from '@testing-library/react';
import { useDailyVoice } from '@/hooks/useDailyVoice';
import { ApiError } from '@/lib/api';

const mockJoinRoomVoice = jest.fn();
const mockGetUserMedia = jest.fn();
const microphone = Object.assign(new EventTarget(), { stop: jest.fn(), readyState: 'live', enabled: true });
const stream = { getTracks: () => [microphone], getAudioTracks: () => [microphone] };
const mockListeners = new Map<string, (event?: object) => void>();
const mockCall = {
  on: (event: string, listener: (event?: object) => void) => mockListeners.set(event, listener),
  join: jest.fn(),
  destroy: jest.fn(),
  setLocalAudio: jest.fn(),
  participants: jest.fn(),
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
  microphone.enabled = true;
  microphone.readyState = 'live';
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: mockGetUserMedia } });
  mockGetUserMedia.mockResolvedValue(stream);
  mockListeners.clear();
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
  expect(microphone.stop).toHaveBeenCalledTimes(1);
});

it.each([{ isGuest: true }, { canJoin: false }, { bearerToken: null }])('blocks an ineligible join %j', async changes => {
  const { result } = renderHook(() => useDailyVoice({ ...options, ...changes }));
  expect(result.current.canJoin).toBe(false);
  await act(() => result.current.joinVoice());
  expect(mockGetUserMedia).not.toHaveBeenCalled();
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  expect(mockCreateCallObject).not.toHaveBeenCalled();
});

it('joins once on tap with the mic on, reflects track changes, and destroys the call on leave', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  expect(mockGetUserMedia).not.toHaveBeenCalled();
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  await act(async () => { await Promise.all([result.current.joinVoice(), result.current.joinVoice()]); });
  expect(mockJoinRoomVoice).toHaveBeenCalledTimes(1);
  expect(mockGetUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
  expect(mockCreateCallObject).toHaveBeenCalledWith(expect.objectContaining({ audioSource: microphone, startAudioOff: false, videoSource: false }));
  expect(mockCall.join).toHaveBeenCalledWith({ url: credentials.roomUrl, token: credentials.meetingToken });
  expect(result.current.isMicOn).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenCalledWith(false);
  expect(microphone.enabled).toBe(false);
  mockCall.participants.mockReturnValue(_participants('off'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.getSeatState('me')?.muted).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenCalledWith(true);
  expect(microphone.enabled).toBe(true);
  expect(result.current.isMicOn).toBe(true);
  mockCall.participants.mockReturnValue(_participants('playable'));
  act(() => mockListeners.get('participant-updated')?.());
  expect(result.current.isMicOn).toBe(true);
  await act(() => result.current.leaveVoice());
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(microphone.stop).toHaveBeenCalledTimes(1);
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
  expect(microphone.enabled).toBe(false);
  mockCall.participants.mockReturnValue(_participants('playable'));
  microphone.enabled = true;
  act(() => mockListeners.get('participant-updated')?.());
  expect(microphone.enabled).toBe(false);
  expect(result.current.isMicOn).toBe(false);
  expect(result.current.getSeatState('me')?.muted).toBe(true);
  act(() => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenLastCalledWith(true);
  mockCall.participants.mockReturnValue(_participants('off'));
  microphone.enabled = false;
  act(() => mockListeners.get('participant-updated')?.());
  expect(microphone.enabled).toBe(true);
  expect(result.current.isMicOn).toBe(true);
  expect(result.current.getSeatState('me')?.muted).toBe(false);
  expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
});

it('starts the local seat muted when Daily joins with the microphone off', async () => {
  mockCall.participants.mockReturnValue(_participants('off'));
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(result.current.isMicOn).toBe(false);
  expect(microphone.enabled).toBe(false);
  act(() => result.current.toggleMic());
  expect(microphone.enabled).toBe(true);
  expect(mockCall.setLocalAudio).toHaveBeenLastCalledWith(true);
});

it('ends the call if the owned microphone was stopped while muted', async () => {
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  act(() => result.current.toggleMic());
  microphone.readyState = 'ended';
  await act(async () => result.current.toggleMic());
  expect(mockCall.setLocalAudio).toHaveBeenCalledTimes(1);
  expect(mockCall.destroy).toHaveBeenCalledTimes(1);
  expect(result.current.error).toMatch(/microphone/i);
  expect(result.current.isJoined).toBe(false);
});

it('requests no allowance when microphone access is denied', async () => {
  mockGetUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  const { result } = renderHook(() => useDailyVoice(options));
  await act(() => result.current.joinVoice());
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  expect(mockCreateCallObject).not.toHaveBeenCalled();
  expect(result.current.isJoined).toBe(false);
  expect(result.current.isMicOn).toBe(false);
  expect(result.current.error).toMatch(/microphone.*permissions/i);
});

it('stops a microphone granted after navigation and never requests a token', async () => {
  let grant!: (stream: object) => void;
  mockGetUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  const { result, unmount } = renderHook(() => useDailyVoice(options));
  let joining!: Promise<void>;
  act(() => { joining = result.current.joinVoice(); });
  unmount();
  await act(async () => { grant(stream); await joining; });
  expect(microphone.stop).toHaveBeenCalledTimes(1);
  expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  expect(mockCreateCallObject).not.toHaveBeenCalled();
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
  expect(microphone.stop).toHaveBeenCalledTimes(1);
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

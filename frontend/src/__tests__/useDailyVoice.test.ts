/**
 * @jest-environment jsdom
 */

import { act, renderHook } from '@testing-library/react';
import { useDailyVoice } from '@/hooks/useDailyVoice';
import { ApiError } from '@/lib/api';

const mockJoinRoomVoice = jest.fn();

jest.mock('@/lib/api', () => ({
  ApiError: jest.requireActual('@/lib/api').ApiError,
  joinRoomVoice: (...args: unknown[]) => mockJoinRoomVoice(...args),
}));

jest.mock('@/contexts/GuestContext', () => ({
  useGuest: () => ({ guestSession: { displayName: 'Viv', sessionId: 'recovery-key-1' } }),
}));

jest.mock('@daily-co/daily-js', () => ({
  __esModule: true,
  default: {
    createCallObject: () => ({
      on: jest.fn(),
      join: jest.fn().mockResolvedValue(undefined),
      setLocalAudio: jest.fn(),
      participants: () => ({}),
    }),
  },
}));

beforeEach(() => {
  mockJoinRoomVoice.mockReset();
  mockJoinRoomVoice.mockResolvedValue({
    roomName: 'room-abc123',
    roomUrl: 'https://example.daily.co/room-abc123',
    meetingToken: 'meeting-token',
    expiresAt: '2026-11-26T01:00:00.000Z',
  });
});

async function _joinAs(isGuest: boolean) {
  const { result } = renderHook(() =>
    useDailyVoice({ roomCode: 'ABC123', bearerToken: 'bearer-token', isGuest }),
  );
  await act(() => result.current.joinVoice());
}

describe('useDailyVoice', () => {
  it.each([
    [403, 'Forbidden', 'Voice is only available to players in this room.'],
    [409, 'Voice unavailable', 'Voice is only available while this game is active.'],
    [500, 'Failed to join voice', 'Could not create a voice session right now.'],
  ] as const)('returns the public reason for a %i voice rejection', async (status, error, message) => {
    mockJoinRoomVoice.mockRejectedValueOnce(new ApiError(status, error, { error, message }));
    const { result } = renderHook(() =>
      useDailyVoice({ roomCode: 'ABC123', bearerToken: 'bearer-token', isGuest: false }),
    );
    await act(() => result.current.joinVoice());
    expect(result.current.error).toBe(message);
  });

  it('passes the guest identity for a guest session', async () => {
    await _joinAs(true);

    expect(mockJoinRoomVoice).toHaveBeenCalledWith('ABC123', 'bearer-token', {
      displayName: 'Viv',
      recoveryKey: 'recovery-key-1',
    });
  });

  it('passes no guest identity for a registered session, even with a guest session stored', async () => {
    await _joinAs(false);

    expect(mockJoinRoomVoice).toHaveBeenCalledWith('ABC123', 'bearer-token', undefined);
  });
});

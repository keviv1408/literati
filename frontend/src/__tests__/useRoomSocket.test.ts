/**
 * Unit tests for the useRoomSocket hook.
 *
 * We replace the global WebSocket with a lightweight mock so we can control
 * exactly which events fire and when, without needing a real backend.
 *
 * Tested scenarios:
 * • Hook stays idle when roomCode or sessionId is null
 * • WebSocket URL is correctly constructed (ws:// prefix, token param)
 * • Status transitions: connecting → connected → disconnected
 * • 'connected' event sets myPlayerId and triggers join-room message
 * • 'room-joined' snapshot populates players array
 * • 'player-joined' appends new player to the list
 * • 'player-joined' deduplicates if same playerId already present
 * • 'player-kicked' (broadcast) removes the player from the list
 * • 'player-left' removes the player from the list
 * • 'you-were-kicked' sets isKicked (does NOT affect players list)
 * • player-kicked message matching the caller's sessionId sets isKicked
 * • player-kicked with sentinel "*" also sets isKicked
 * • player-kicked targeting a DIFFERENT sessionId is ignored
 * • addKickedRoom is called when kicked
 * • onKicked callback fires once
 * • Socket is closed on unmount
 * • kickReason reflects the server's reason string
 * • Default reason is used when server omits the reason field
 * • emit() sends JSON when the socket is OPEN
 * • emit() is a no-op when the socket is not OPEN
 * • kickPlayer() sends kick-player message when socket is OPEN
 * • kickPlayer() is a no-op when the socket is not OPEN
 */

import { renderHook, act } from '@testing-library/react';
import {
  useRoomSocket as useRoomSocketImpl,
  type UseRoomSocketOptions,
} from '@/hooks/useRoomSocket';
import * as Safety from '@/contexts/SafetyContext';
import * as kickedRoomsModule from '@/lib/kickedRooms';

function useRoomSocket(options: UseRoomSocketOptions) {
  return useRoomSocketImpl({
    bearerToken: 'test-token',
    ...options,
  });
}

// ── Mock WebSocket ────────────────────────────────────────────────────────────

interface MockWsInstance {
  onopen: (() => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  close: jest.Mock;
  send: jest.Mock;
  readyState: number;
  url: string;
}

// Collect every instance created so tests can interact with them.
const wsInstances: MockWsInstance[] = [];

class MockWebSocket {
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = jest.fn((code?: number, reason?: string) => {
    this.readyState = MockWebSocket.CLOSED;
    // Trigger the close handler so the hook can update state.
    this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
  });
  send = jest.fn();
  readyState: number = MockWebSocket.CONNECTING;
  url: string;

  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  constructor(url: string) {
    this.url = url;
    wsInstances.push(this as unknown as MockWsInstance);
  }
}

// ── Jest setup ────────────────────────────────────────────────────────────────

beforeAll(() => {
  // Replace global WebSocket with mock.
  (global as unknown as Record<string, unknown>).WebSocket = MockWebSocket;
});

beforeEach(() => {
  wsInstances.length = 0;
  window.localStorage.clear();
  jest.clearAllMocks();
});

// ── Helper: simulate open ─────────────────────────────────────────────────────

function openSocket(instance: MockWsInstance) {
  act(() => {
    instance.readyState = MockWebSocket.OPEN;
    instance.onopen?.();
  });
}

function sendMessage(instance: MockWsInstance, data: unknown) {
  act(() => {
    instance.onmessage?.({ data: JSON.stringify(data) });
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('useRoomSocket', () => {
  it('passes the blocked players of each connection and each change on', () => {
    const syncBlocked = jest.fn();
    const safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, syncBlocked });
    renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' }));
    openSocket(wsInstances[0]);
    sendMessage(wsInstances[0], { type: 'connected', playerId: 'me', blockedPlayerIds: ['kim'] });
    // An older server sends no list, which says nothing about blocks.
    sendMessage(wsInstances[0], { type: 'connected', playerId: 'me' });
    sendMessage(wsInstances[0], { type: 'blocked_players', blockedPlayerIds: ['kim', 'lee'] });
    sendMessage(wsInstances[0], { type: 'blocked_players', blockedPlayerIds: [] });
    expect(syncBlocked.mock.calls).toEqual([[['kim']], [['kim', 'lee']], [[]]]);
    safety.mockRestore();
  });

  describe('idle / guard conditions', () => {
    it('stays idle and does not open a socket when roomCode is null', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: null, sessionId: 'sess-1' })
      );
      expect(wsInstances).toHaveLength(0);
      expect(result.current.wsStatus).toBe('idle');
    });

    it('tries the cached token while the HTTP session id is unavailable', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: null })
      );
      expect(wsInstances).toHaveLength(1);
      expect(result.current.wsStatus).toBe('connecting');
    });

    it('stays idle when both roomCode and sessionId are null', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: null, sessionId: null })
      );
      expect(wsInstances).toHaveLength(0);
    });
  });

  describe('WebSocket URL construction', () => {
    it('uses the ws:// scheme for http API URLs', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      expect(wsInstances).toHaveLength(1);
      expect(wsInstances[0].url).toMatch(/^ws:\/\//);
    });

    it('connects to the room-specific /ws/room/<ROOMCODE> endpoint', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'abc123', sessionId: 'sess-1' })
      );
      expect(wsInstances[0].url).toContain('/ws/room/ABC123');
    });

    it('appends the bearer token as a query param when provided', () => {
      renderHook(() =>
        useRoomSocket({
          roomCode: 'ABC123',
          sessionId: 'sess-1',
          bearerToken: 'my-token',
        })
      );
      expect(wsInstances[0].url).toContain('token=my-token');
    });

    it('stays idle when bearerToken is null', () => {
      const { result } = renderHook(() =>
        useRoomSocket({
          roomCode: 'ABC123',
          sessionId: 'sess-1',
          bearerToken: null,
        })
      );
      expect(wsInstances).toHaveLength(0);
      expect(result.current.wsStatus).toBe('idle');
    });

    it('includes the default test token when no explicit bearerToken override is provided', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      expect(wsInstances[0].url).toContain('token=test-token');
    });
  });

  describe('status transitions', () => {
    it('starts at "connecting" when a valid roomCode + sessionId are provided', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      expect(result.current.wsStatus).toBe('connecting');
    });

    it('transitions to "connected" once the server sends its connected message', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      expect(result.current.wsStatus).toBe('connecting');
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      expect(result.current.wsStatus).toBe('connected');
    });

    it('transitions to "disconnected" after the socket closes normally', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      act(() => {
        wsInstances[0].readyState = MockWebSocket.CLOSED;
        wsInstances[0].onclose?.({ code: 1000, reason: 'done' });
      });
      expect(result.current.wsStatus).toBe('disconnected');
    });

    it('transitions to "disconnected" when the socket errors and closes', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      act(() => {
        wsInstances[0].onerror?.();
        wsInstances[0].readyState = MockWebSocket.CLOSED;
        wsInstances[0].onclose?.({ code: 1006, reason: '' });
      });
      expect(result.current.wsStatus).toBe('disconnected');
    });
  });

  it('allows game start when an older server does not advertise voice', () => {
    const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'p1' }));
    openSocket(wsInstances[0]);
    sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
    expect(result.current.voiceEnabled).toBeNull();
    act(() => result.current.changeVoiceEnabled(true));
    expect(result.current.voiceSaving).toBe(false);
    expect(wsInstances[0].send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'set_voice_enabled', enabled: true }));
    expect(result.current.startGame()).toBe(true);
  });

  it('sends a rematch difficulty update and reflects settings from other lobby sockets', () => {
    const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'p1' }));
    const ws = wsInstances[0];
    expect(result.current.changeRematchBotDifficulty('easy')).toBe(false);
    openSocket(ws);
    sendMessage(ws, { type: 'connected', userId: 'p1', botDifficulty: 'hard' });
    expect(result.current.rematchBotDifficulty).toBe('hard');
    act(() => { expect(result.current.changeRematchBotDifficulty('easy')).toBe(true); });
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'set_rematch_bot_difficulty', botDifficulty: 'easy' }));
    expect(result.current.rematchBotDifficulty).toBe('easy');
    sendMessage(ws, { type: 'rematch_bot_difficulty_changed', botDifficulty: 'medium' });
    expect(result.current.rematchBotDifficulty).toBe('medium');
  });

  it('keeps voice off until the server confirms a change and recovers from a rejected request', () => {
    const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'p1' }));
    openSocket(wsInstances[0]);
    sendMessage(wsInstances[0], { type: 'connected', userId: 'p1', voiceEnabled: false });
    expect(result.current.voiceEnabled).toBe(false);

    act(() => result.current.changeVoiceEnabled(true));
    expect(wsInstances[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'set_voice_enabled', enabled: true }));
    expect(result.current.voiceEnabled).toBe(false);
    expect(result.current.voiceSaving).toBe(true);
    sendMessage(wsInstances[0], { type: 'error', message: 'Could not change voice chat.' });
    expect(result.current.voiceSaving).toBe(false);

    act(() => result.current.changeVoiceEnabled(true));
    sendMessage(wsInstances[0], { type: 'voice_enabled_changed', enabled: true });
    expect(result.current.voiceSaving).toBe(false);
    expect(result.current.voiceEnabled).toBe(true);
    expect(result.current.lastError).toBeNull();
  });

  describe('reconnect', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    });
    afterEach(() => {
      jest.mocked(Math.random).mockRestore();
      jest.useRealTimers();
    });

    const PLAYER = { playerId: 'p1', displayName: 'A', avatarId: null, isGuest: true, isHost: true };

    function dropSocket(instance: MockWsInstance, code = 1006) {
      act(() => {
        instance.readyState = MockWebSocket.CLOSED;
        instance.onclose?.({ code, reason: '' });
      });
    }

    it('uses the saved voice setting on reconnect and releases an unacknowledged change', () => {
      const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'p1' }));
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1', voiceEnabled: true });
      expect(result.current.voiceEnabled).toBe(true);

      act(() => result.current.changeVoiceEnabled(false));
      expect(result.current.voiceSaving).toBe(true);
      dropSocket(wsInstances[0]);
      act(() => { jest.advanceTimersByTime(1000); });
      openSocket(wsInstances[1]);
      sendMessage(wsInstances[1], { type: 'connected', userId: 'p1', voiceEnabled: false });

      expect(result.current.voiceSaving).toBe(false);
      expect(result.current.voiceEnabled).toBe(false);
    });

    it('keeps a heartbeat-only lobby pending until a fresh socket receives its own seat', () => {
      const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: null }));
      const first = wsInstances[0];
      openSocket(first);
      sendMessage(first, { type: 'connected' });
      sendMessage(first, { type: 'heartbeat' });
      act(() => { jest.advanceTimersByTime(10_000); });
      sendMessage(first, { type: 'heartbeat' });
      expect(result.current.wsStatus).toBe('connecting');
      expect(result.current.startGame()).toBe(false);
      act(() => { jest.advanceTimersByTime(5_000); });
      expect(result.current.wsStatus).toBe('disconnected');
      act(() => { jest.advanceTimersByTime(1000); });

      const second = wsInstances[1];
      openSocket(second);
      sendMessage(first, { type: 'connected', userId: 'other' });
      expect(result.current.myPlayerId).toBeNull();
      sendMessage(second, { type: 'connected', userId: 'p1' });
      sendMessage(second, { type: 'room_players', players: [{ ...PLAYER, isHost: true }] });
      expect(result.current.wsStatus).toBe('connected');
      expect(result.current.myPlayerId).toBe('p1');
      expect(result.current.players).toEqual([expect.objectContaining({ playerId: 'p1', isHost: true })]);
    });

    it('reopens the socket with backoff after an abnormal close and keeps the roster', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      sendMessage(wsInstances[0], { type: 'room_players', players: [{ ...PLAYER, userId: 'p1' }] });

      dropSocket(wsInstances[0]);
      expect(result.current.wsStatus).toBe('disconnected');
      expect(result.current.players).toHaveLength(1);
      expect(wsInstances).toHaveLength(1);

      act(() => { jest.advanceTimersByTime(1000); });
      expect(wsInstances).toHaveLength(2);
      expect(result.current.wsStatus).toBe('disconnected');
      expect(result.current.players).toHaveLength(1);

      // Second failure backs off to 2s.
      dropSocket(wsInstances[1]);
      act(() => { jest.advanceTimersByTime(1999); });
      expect(wsInstances).toHaveLength(2);
      act(() => { jest.advanceTimersByTime(1); });
      expect(wsInstances).toHaveLength(3);

      openSocket(wsInstances[2]);
      sendMessage(wsInstances[2], { type: 'connected', userId: 'p1' });
      expect(result.current.wsStatus).toBe('connected');
    });

    it('keeps the lobby connected on token refresh and uses the new token after a disconnect', () => {
      const { rerender } = renderHook(
        ({ bearerToken }) => useRoomSocket({ roomCode: 'ABC123', sessionId: 'player', bearerToken }),
        { initialProps: { bearerToken: 'original' } },
      );
      const original = wsInstances[0];
      openSocket(original);
      rerender({ bearerToken: 'refreshed' });
      expect(wsInstances).toHaveLength(1);
      expect(original.close).not.toHaveBeenCalled();

      dropSocket(original);
      act(() => { jest.advanceTimersByTime(1000); });
      expect(new URL(wsInstances[1].url).searchParams.get('token')).toBe('refreshed');
    });

    it('keeps retrying with the delay capped at 30 s and never gives up', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]) {
        dropSocket(wsInstances[wsInstances.length - 1]);
        act(() => { jest.advanceTimersByTime(delay); });
      }
      expect(wsInstances).toHaveLength(9);
      expect(result.current.wsStatus).toBe('disconnected');
      expect(result.current.lastError).toBeNull();
    });

    it('does not reconnect after a deliberate server close (4xxx)', () => {
      renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' }));
      dropSocket(wsInstances[0], 4001);
      act(() => { jest.advanceTimersByTime(60_000); });
      expect(wsInstances).toHaveLength(1);
    });

    it('reconnects after a clean close (1000) that the client did not start', () => {
      const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' }));
      dropSocket(wsInstances[0], 1000);
      expect(result.current.wsStatus).toBe('disconnected');
      act(() => { jest.advanceTimersByTime(1000); });
      expect(wsInstances).toHaveLength(2);
    });

    it('keeps a pending jittered retry when the tab becomes visible', () => {
      renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' }));
      dropSocket(wsInstances[0]);
      dropSocket(wsInstances[0]); // duplicate close is ignored
      expect(wsInstances).toHaveLength(1);
      act(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(wsInstances).toHaveLength(1);
      act(() => { jest.advanceTimersByTime(1000); });
      expect(wsInstances).toHaveLength(2);
    });

    it('does not reconnect after unmount', () => {
      const { unmount } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      dropSocket(wsInstances[0]);
      unmount();
      act(() => { jest.advanceTimersByTime(60_000); });
      expect(wsInstances).toHaveLength(1);
    });
  });

  describe('silence check', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const HOST = { userId: 'p1', displayName: 'Host', avatarId: null, isGuest: true, isHost: true };

    function joinLobby({ heartbeat = true } = {}) {
      const hook = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' }));
      openSocket(wsInstances[0]);
      if (heartbeat) sendMessage(wsInstances[0], { type: 'heartbeat' });
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      sendMessage(wsInstances[0], { type: 'room_players', players: [HOST] });
      return hook;
    }

    function wake(trigger: 'visible' | 'online') {
      act(() => {
        if (trigger === 'online') {
          window.dispatchEvent(new Event('online'));
          return;
        }
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }

    it('replaces a socket that goes 35 s without a message after a heartbeat and keeps the roster', () => {
      const { result } = joinLobby();
      act(() => { jest.advanceTimersByTime(20_000); });
      sendMessage(wsInstances[0], { type: 'heartbeat' });
      act(() => { jest.advanceTimersByTime(34_999); });
      expect(wsInstances).toHaveLength(1);

      act(() => { jest.advanceTimersByTime(1); });
      expect(wsInstances[0].close).toHaveBeenCalled();
      expect(wsInstances).toHaveLength(1);
      act(() => { jest.advanceTimersByTime(1000); });
      expect(wsInstances).toHaveLength(2);
      expect(result.current.players).toEqual([expect.objectContaining({ playerId: 'p1' })]);
    });

    it.each(['visible', 'online'] as const)(
      'backs off on %s when the last message is over 20 s old',
      (trigger) => {
        const { result } = joinLobby();
        act(() => { jest.advanceTimersByTime(19_000); });
        wake(trigger);
        expect(wsInstances).toHaveLength(1);

        act(() => { jest.advanceTimersByTime(1_001); });
        wake(trigger);
        expect(wsInstances[0].close).toHaveBeenCalled();
        expect(wsInstances).toHaveLength(1);
        act(() => { jest.advanceTimersByTime(1000); });
        expect(wsInstances).toHaveLength(2);
        expect(result.current.players).toEqual([expect.objectContaining({ playerId: 'p1' })]);
      },
    );

    it('never arms when no heartbeat arrives', () => {
      joinLobby({ heartbeat: false });
      act(() => { jest.advanceTimersByTime(120_000); });
      wake('visible');
      wake('online');
      expect(wsInstances).toHaveLength(1);
      expect(wsInstances[0].close).not.toHaveBeenCalled();
    });
  });

  describe('kick handling', () => {
    // The new protocol uses 'you-were-kicked' to notify the targeted client
    // directly, and 'player-kicked' as a broadcast to observers.
    const addKickedRoomSpy = jest
      .spyOn(kickedRoomsModule, 'addKickedRoom')
      .mockImplementation(() => {});

    afterEach(() => {
      addKickedRoomSpy.mockClear();
    });

    it('sets isKicked when "you-were-kicked" is received', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(result.current.isKicked).toBe(true);
    });

    it('does NOT set isKicked for a "player-kicked" broadcast (observer message)', () => {
      // player-kicked is a broadcast to observers; isKicked stays false for
      // clients that are NOT the target.
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'player-kicked',
        roomCode: 'ABC123',
        playerId: 'some-other-player',
      });
      expect(result.current.isKicked).toBe(false);
    });

    it('uses a default kick reason after "you-were-kicked"', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(result.current.kickReason).toBeTruthy();
      expect(typeof result.current.kickReason).toBe('string');
    });

    it('calls addKickedRoom with the room code on "you-were-kicked"', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(addKickedRoomSpy).toHaveBeenCalledWith('ABC123');
    });

    it('fires the onKicked callback once on "you-were-kicked"', () => {
      const onKicked = jest.fn();
      renderHook(() =>
        useRoomSocket({
          roomCode: 'ABC123',
          sessionId: 'sess-1',
          onKicked,
        })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(onKicked).toHaveBeenCalledTimes(1);
    });

    it('closes the socket after "you-were-kicked"', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(wsInstances[0].close).toHaveBeenCalled();
    });

    it('reports "disconnected" after "you-were-kicked" on a confirmed socket', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      expect(result.current.wsStatus).toBe('connected');

      sendMessage(wsInstances[0], {
        type: 'you-were-kicked',
        roomCode: 'ABC123',
      });
      expect(result.current.wsStatus).toBe('disconnected');
    });

    it('ignores non-JSON messages without throwing', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      expect(() =>
        act(() => {
          wsInstances[0].onmessage?.({ data: 'plain text — not JSON' });
        })
      ).not.toThrow();
      expect(result.current.isKicked).toBe(false);
    });

    it('ignores unknown message types', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'unknown-event',
        sessionId: 'sess-1',
      });
      expect(result.current.isKicked).toBe(false);
    });
  });

  // ── connected event & join-room auto-send ────────────────────────────────

  describe('connected event', () => {
    it('records myPlayerId from the connected message', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'connected',
        playerId: 'server-player-id',
        displayName: 'Alice',
      });
      expect(result.current.myPlayerId).toBe('server-player-id');
    });

    it('sends join-room after receiving the connected message', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      // Reset send mock so we only see messages after connected
      wsInstances[0].send.mockClear();
      sendMessage(wsInstances[0], {
        type: 'connected',
        playerId: 'server-player-id',
      });
      expect(wsInstances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'join-room', roomCode: 'ABC123' })
      );
    });

    it('uppercases the roomCode in the join-room message', () => {
      renderHook(() =>
        useRoomSocket({ roomCode: 'abc123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      wsInstances[0].send.mockClear();
      sendMessage(wsInstances[0], { type: 'connected', playerId: 'pid' });
      expect(wsInstances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'join-room', roomCode: 'ABC123' })
      );
    });
  });

  // ── Player list management ─────────────────────────────────────────────────

  describe('player list management', () => {
    const PLAYER_ALICE = {
      playerId: 'p-alice',
      displayName: 'Alice',
      avatarId: null,
      isGuest: false,
      isHost: true,
    };
    const PLAYER_BOB = {
      playerId: 'p-bob',
      displayName: 'Bob',
      avatarId: null,
      isGuest: true,
      isHost: false,
    };
    const PLAYER_CAROL = {
      playerId: 'p-carol',
      displayName: 'Carol',
      avatarId: null,
      isGuest: false,
      isHost: false,
    };

    it('populates players from room-joined snapshot', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      expect(result.current.players).toHaveLength(2);
      expect(result.current.players[0].playerId).toBe('p-alice');
      expect(result.current.players[1].playerId).toBe('p-bob');
    });

    it('correctly sets isHost flag from the snapshot', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      const alice = result.current.players.find((p) => p.playerId === 'p-alice');
      expect(alice?.isHost).toBe(true);
      const bob = result.current.players.find((p) => p.playerId === 'p-bob');
      expect(bob?.isHost).toBe(false);
    });

    it('appends a new player on player-joined', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE],
      });
      sendMessage(wsInstances[0], {
        type: 'player-joined',
        roomCode: 'ABC123',
        player: PLAYER_BOB,
      });
      expect(result.current.players).toHaveLength(2);
      expect(result.current.players[1].playerId).toBe('p-bob');
    });

    it('deduplicates player-joined for a playerId already in the list', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      // Send a duplicate join for Bob
      sendMessage(wsInstances[0], {
        type: 'player-joined',
        roomCode: 'ABC123',
        player: PLAYER_BOB,
      });
      expect(result.current.players).toHaveLength(2);
    });

    it('removes a player on player-kicked broadcast', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB, PLAYER_CAROL],
      });
      sendMessage(wsInstances[0], {
        type: 'player-kicked',
        roomCode: 'ABC123',
        playerId: 'p-bob',
      });
      expect(result.current.players).toHaveLength(2);
      expect(result.current.players.find((p) => p.playerId === 'p-bob')).toBeUndefined();
    });

    it('does NOT set isKicked on a player-kicked broadcast (observer message)', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      sendMessage(wsInstances[0], {
        type: 'player-kicked',
        roomCode: 'ABC123',
        playerId: 'p-bob',
      });
      // isKicked should still be false — the 'you-were-kicked' message is
      // sent only to the targeted client
      expect(result.current.isKicked).toBe(false);
    });

    it('removes a player on player-left', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      sendMessage(wsInstances[0], {
        type: 'player-left',
        roomCode: 'ABC123',
        playerId: 'p-bob',
      });
      expect(result.current.players).toHaveLength(1);
      expect(result.current.players[0].playerId).toBe('p-alice');
    });

    it('ignores player-joined when the player field is missing', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE],
      });
      sendMessage(wsInstances[0], {
        type: 'player-joined',
        roomCode: 'ABC123',
        // no player field
      });
      expect(result.current.players).toHaveLength(1);
    });

    it('resets players to empty array on new connection attempt', () => {
      const { result, rerender } = renderHook(
        ({ rc }: { rc: string | null }) =>
          useRoomSocket({ roomCode: rc, sessionId: 'sess-1' }),
        { initialProps: { rc: 'ABC123' as string | null } }
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type: 'room-joined',
        roomCode: 'ABC123',
        players: [PLAYER_ALICE, PLAYER_BOB],
      });
      expect(result.current.players).toHaveLength(2);

      // Drop connection then reconnect with a new room code
      rerender({ rc: null });
      rerender({ rc: 'XYZ999' });
      // A fresh socket is created; players should reset to []
      expect(result.current.players).toHaveLength(0);
    });
  });

  // ── kickPlayer ────────────────────────────────────────────────────────────

  describe('server-announced close', () => {
    it('treats a "closing" message as a fatal error and closes the socket', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'closing', code: 4005, reason: 'Room not accepting connections' });
      expect(result.current.wsStatus).toBe('error');
      expect(result.current.lastError).toBe('Room not accepting connections');
      expect(wsInstances[0].close).toHaveBeenCalled();
    });

    it('surfaces a 4xxx close code as an error', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      act(() => {
        wsInstances[0].readyState = MockWebSocket.CLOSED;
        wsInstances[0].onclose?.({ code: 4001, reason: 'Unauthorized' });
      });
      expect(result.current.wsStatus).toBe('error');
      expect(result.current.lastError).toBe('Unauthorized');
    });

    it('reports the stop code and clears it on a new connection', () => {
      jest.useFakeTimers();
      const { result, rerender } = renderHook(
        ({ token }: { token: string }) =>
          useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1', bearerToken: token }),
        { initialProps: { token: 'old-token' } }
      );
      expect(result.current.stopCode).toBeNull();
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'closing', code: 4001, reason: 'Unauthorized' });
      expect(result.current.wsStatus).toBe('error');
      expect(result.current.stopCode).toBe(4001);

      rerender({ token: 'new-token' });
      expect(wsInstances).toHaveLength(1);
      act(() => { jest.advanceTimersByTime(1000); });
      expect(wsInstances).toHaveLength(2);
      openSocket(wsInstances[1]);
      expect(result.current.stopCode).toBeNull();
      jest.useRealTimers();
    });
  });

  describe('kickPlayer', () => {
    it('sends the kick_player message the room server expects when OPEN', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      act(() => {
        result.current.kickPlayer('target-player-id');
      });
      expect(wsInstances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'kick_player', targetId: 'target-player-id' })
      );
    });

    it('asks the server to make another player the host', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      act(() => {
        result.current.makeHost('target-player-id');
      });
      expect(wsInstances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'make_host', targetId: 'target-player-id' })
      );
    });

    it('does nothing when the socket is not OPEN', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      // Do NOT call openSocket — socket stays in CONNECTING state
      act(() => {
        result.current.kickPlayer('target-id');
      });
      expect(wsInstances[0].send).not.toHaveBeenCalled();
    });

    it('does nothing when roomCode is null', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: null, sessionId: 'sess-1' })
      );
      // Hook should be idle (no socket opened)
      act(() => {
        result.current.kickPlayer('target-id');
      });
      expect(wsInstances).toHaveLength(0);
    });
  });

  describe('emit', () => {
    it('sends a JSON payload when the socket is OPEN', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], { type: 'connected', userId: 'p1' });
      act(() => {
        result.current.emit('ping', { timestamp: 123 });
      });
      expect(wsInstances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'ping', payload: { timestamp: 123 } })
      );
    });

    it('does nothing when the socket is still connecting', () => {
      // readyState is CONNECTING (0) at creation — do not call onopen
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      act(() => {
        result.current.emit('ping', {});
      });
      expect(wsInstances[0].send).not.toHaveBeenCalled();
    });
  });

  describe('unmount cleanup', () => {
    it('closes the socket when the hook unmounts', () => {
      const { unmount } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      unmount();
      expect(wsInstances[0].close).toHaveBeenCalled();
    });
  });

  // ── Bot indicator support ──────────────────────────────────
  //
  // The `lobby-starting` / `game_starting` events carry the final seat list
  // including bot players. The hook must propagate the `isBot` flag so the
  // lobby UI can render BotBadge indicators for bot-occupied seats.

  describe('bot indicator support ', () => {
    const BOT_SEAT = {
      playerId:    'bot-quirky-turing',
      displayName: 'Quirky Turing',
      avatarId:    null,
      isGuest:     false,
      isHost:      false,
      teamId:      2,
      isBot:       true,
    };
    const HUMAN_SEAT = {
      playerId:    'p-alice',
      displayName: 'Alice',
      avatarId:    null,
      isGuest:     false,
      isHost:      true,
      teamId:      1,
      isBot:       false,
    };

    it('sets isBot=true for bot entries in lobby-starting snapshot', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type:      'lobby-starting',
        roomCode:  'ABC123',
        seats:     [HUMAN_SEAT, BOT_SEAT],
        botsAdded: ['bot-quirky-turing'],
      });
      expect(result.current.lobbyStarting).toBe(true);
      const bot = result.current.players.find((p) => p.playerId === 'bot-quirky-turing');
      expect(bot).toBeDefined();
      expect(bot?.isBot).toBe(true);
    });

    it('sets isBot=false for human entries in lobby-starting snapshot', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type:      'lobby-starting',
        roomCode:  'ABC123',
        seats:     [HUMAN_SEAT, BOT_SEAT],
        botsAdded: ['bot-quirky-turing'],
      });
      const human = result.current.players.find((p) => p.playerId === 'p-alice');
      expect(human).toBeDefined();
      expect(human?.isBot).toBe(false);
    });

    it('defaults isBot to false when flag is absent from lobby-starting entry', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      const seatWithoutIsBot = { ...HUMAN_SEAT };
      // Remove isBot to simulate legacy server not sending the field
      const { isBot: _, ...seatLegacy } = seatWithoutIsBot;
      void _;
      sendMessage(wsInstances[0], {
        type:  'lobby-starting',
        seats: [seatLegacy],
      });
      const player = result.current.players.find((p) => p.playerId === 'p-alice');
      expect(player?.isBot).toBe(false);
    });

    it('sets isBot=true for bot entries in game_starting snapshot', () => {
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type:  'game_starting',
        seats: [HUMAN_SEAT, BOT_SEAT],
      });
      expect(result.current.lobbyStarting).toBe(true);
      const bot = result.current.players.find((p) => p.playerId === 'bot-quirky-turing');
      expect(bot?.isBot).toBe(true);
    });

    it('lists the players whose seat is held apart from the connected ones', () => {
      const { result } = renderHook(() => useRoomSocket({ roomCode: 'ABC123', sessionId: 'session-1', bearerToken: 'token' }));
      const ws = wsInstances[0];
      const host = { userId: 'host', displayName: 'Hana', avatarId: null, isGuest: true, isHost: true, teamId: 1 };
      const friend = { userId: 'friend', displayName: 'Gita', avatarId: 'avatar-3', isGuest: true, isHost: false, teamId: 2 };
      const roster = (message: object) => act(() => {
        ws.onmessage?.({ data: JSON.stringify({ type: 'room_players', ...message }) } as MessageEvent);
      });
      roster({ players: [host], reconnecting: [friend] });
      expect(result.current.players).toEqual([expect.objectContaining({ playerId: 'host' })]);
      expect(result.current.reconnectingPlayers).toEqual([{ ...friend, playerId: 'friend', isReconnecting: true }]);
      roster({ players: [host, friend] });
      expect(result.current.reconnectingPlayers).toEqual([]);

      roster({ players: [host], reconnecting: [friend] });
      act(() => {
        ws.onmessage?.({ data: JSON.stringify({ type: 'lobby-starting', seats: [
          { playerId: 'host', displayName: 'Hana', teamId: 1 }, { playerId: 'friend', displayName: 'Gita', teamId: 2 },
        ] }) } as MessageEvent);
      });
      expect(result.current.players).toHaveLength(2);
      expect(result.current.reconnectingPlayers).toEqual([]);
    });

    it('propagates isBot from room_players snapshot', () => {
      // room_players atomically replaces the player list; isBot must be passed
      // through transparently so the seats effect in the room page sees it.
      const { result } = renderHook(() =>
        useRoomSocket({ roomCode: 'ABC123', sessionId: 'sess-1' })
      );
      openSocket(wsInstances[0]);
      sendMessage(wsInstances[0], {
        type:    'room_players',
        players: [
          { ...HUMAN_SEAT },
          { ...BOT_SEAT },
        ],
      });
      const bot = result.current.players.find((p) => p.playerId === 'bot-quirky-turing');
      expect(bot?.isBot).toBe(true);
      const human = result.current.players.find((p) => p.playerId === 'p-alice');
      expect(human?.isBot).toBe(false);
    });
  });
});

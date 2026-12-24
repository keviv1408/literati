/**
 * @jest-environment jsdom
 *
 * Tests for /game/[room-id] — *
 * • Renders loading state immediately on mount.
 * • Renders "Invalid Room Code" error for malformed room IDs (e.g. "ABC").
 * • Renders "Room Not Found" error when GET /api/rooms/:code returns 404.
 * • Keeps retrying the room load behind the loading view on any other failure.
 * • Redirects to /room/<CODE> when room status is 'waiting'.
 * • Redirects to /room/<CODE> when room status is 'starting'.
 * • Renders game view (data-testid="game-view") for 'in_progress' rooms.
 * • Renders "Game Cancelled" state for cancelled rooms.
 * • Renders "Game Over" state for completed rooms.
 * • Shows the player-relative score and connection state in the game header and menu.
 * • Turn indicator is NOT rendered when gameState is null.
 * • Player hand area is rendered in the game view footer.
 */

import React from 'react';
import { render, screen, waitFor, act, fireEvent, within, cleanup } from '@testing-library/react';
import type { useGameSocket, UseGameSocketReturn } from '@/hooks/useGameSocket';
import * as Safety from '@/contexts/SafetyContext';
import { getTableAudioContext, playAskFail, playAskSuccess, playDealSound } from '@/lib/audio';
import { i18n } from '@/lib/i18n';
import { queueOpeningDeal } from '@/lib/openingDeal';
import type { ReconnectResult } from '@/hooks/useReconnect';
import type { CardId, DeclarationReveal, GamePlayer, PublicGameState } from '@/types/game';
import portugueseVoices from '@/locales/pt-BR-avatar-voices.json';
import frenchVoices from '@/locales/fr-avatar-voices.json';
import spanishReplies from '@/locales/es-avatar-replies.json';
import japaneseReplies from '@/locales/ja-avatar-replies.json';
import mangoCaptions from '@/locales/en-mango.json';
import avatarReplies from '@/locales/en-avatar-replies.json';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('@/components/RewardResults', () => ({ __esModule: true, default: () => <div data-testid="reward-results" /> }));
jest.mock('@/lib/en-ask-recordings.json', () => ({ 'gecko/5_h': [1] }));
jest.mock('@/lib/audio', () => ({
  ...jest.requireActual('@/lib/audio'),
  getTableAudioContext: jest.fn().mockReturnValue(null),
  playAskFail: jest.fn(),
  playAskSuccess: jest.fn(),
  playDealSound: jest.fn(),
}));

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockSpectatorToken: string | null = null;
// The real router is stable across renders; a new object each render would refetch the room.
const mockRouter = { push: mockPush, replace: mockReplace };
jest.mock('next/navigation', () => ({
  usePathname: () => '/game/ABC123',
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(mockSpectatorToken ? { spectatorToken: mockSpectatorToken } : {}),
}));

type GameSocketOptions = Parameters<typeof useGameSocket>[0];

// Null runs the real hook over MockWebSocket; a test sets it before render to fake the hook.
let mockGameSocket: ((options: GameSocketOptions) => UseGameSocketReturn) | null = null;
jest.mock('@/hooks/useGameSocket', () => {
  const actual = jest.requireActual('@/hooks/useGameSocket');
  return {
    ...actual,
    useGameSocket: (options: GameSocketOptions) =>
      mockGameSocket ? mockGameSocket(options) : actual.useGameSocket(options),
  };
});

// Null runs the real hook; a test sets it before render to fake the session check.
let mockReconnect: ReconnectResult | null = null;
jest.mock('@/hooks/useReconnect', () => {
  const actual = jest.requireActual('@/hooks/useReconnect');
  return {
    ...actual,
    useReconnect: () => mockReconnect ?? actual.useReconnect(),
  };
});

// Mock the API module
const mockGetRoomByCode = jest.fn();
const mockGetGameSummary = jest.fn();
const mockJoinRoomVoice = jest.fn();
const mockSendAsGuest = jest.fn().mockResolvedValue(undefined);
const mockSignInWithOAuth = jest.fn();
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({ auth: { signInWithOAuth: mockSignInWithOAuth } }),
}));
const mockCreateVoiceCall = jest.fn();
jest.mock('@daily-co/daily-js', () => ({ __esModule: true, default: { createCallObject: () => mockCreateVoiceCall() } }));
const mockFetch = jest.fn().mockResolvedValue({
  ok: true,
  json: async () => ({}),
  arrayBuffer: async () => new ArrayBuffer(1),
});
jest.mock('@/lib/api', () => ({
  getRoomByCode: (...args: unknown[]) => mockGetRoomByCode(...args),
  joinRoomVoice: (...args: unknown[]) => mockJoinRoomVoice(...args),
  getVoiceBalance: jest.fn().mockResolvedValue({ remainingSeconds: 3360, totalSeconds: 3600 }),
  getGameSummary: (...args: unknown[]) => mockGetGameSummary(...args),
  getGuestBearerToken: jest.fn().mockResolvedValue('mock-bearer-token'),
  sendAsGuest: (...args: unknown[]) => mockSendAsGuest(...args),
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly body?: unknown
    ) {
      super(message);
      this.name = 'ApiError';
    }
  },
  API_URL: 'http://localhost:3001',
  HTTP_API_URL: 'http://localhost:3001',
}));

// Mock backendSession
jest.mock('@/lib/backendSession', () => ({
  getCachedToken: jest.fn().mockReturnValue('cached-token'),
}));

// Mock kickedRooms
jest.mock('@/lib/kickedRooms', () => ({
  isKickedFromRoom: jest.fn().mockReturnValue(false),
}));

// Mock GuestContext
const mockGuestSession = { displayName: 'TestPlayer', sessionId: 'guest-123' };
jest.mock('@/contexts/GuestContext', () => ({
  useGuest: () => ({ guestSession: mockGuestSession }),
}));

// Mock WebSocket globally — tracks the most recently created instance so tests
// can simulate incoming messages (game_init, etc.) by calling onmessage.
let lastMockWsInstance: MockWebSocket | null = null;

class MockWebSocket {
  // Mirror the standard WebSocket ready-state constants so hooks that check
  // `ws.readyState !== WebSocket.OPEN` work correctly in tests.
  static CONNECTING = 0;
  static OPEN       = 1;
  static CLOSING    = 2;
  static CLOSED     = 3;

  onopen: (() => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  readyState = 0; // CONNECTING
  close() { this.readyState = 3; }
  send = jest.fn<void, [string]>();
  constructor(public url: string) {
    MockWebSocket.latestInstance = this;
    lastMockWsInstance = MockWebSocket.latestInstance;
  }

  static latestInstance: MockWebSocket | null = null;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(global as any).WebSocket = MockWebSocket;

/** Open the WS connection and advance readyState to OPEN (1). */
function openWs() {
  if (lastMockWsInstance) {
    lastMockWsInstance.readyState = 1;
    lastMockWsInstance.onopen?.();
  }
}

/** Push a raw message object through the mock WS onmessage handler. */
function sendWsMessage(msg: Record<string, unknown>) {
  lastMockWsInstance?.onmessage?.({
    data: JSON.stringify(msg),
  } as MessageEvent);
}

// ---------------------------------------------------------------------------
// Import the page AFTER all mocks are set up
// ---------------------------------------------------------------------------

// Dynamic import to allow mock hoisting to work properly
let GamePage: React.ComponentType<{ params: Promise<{ 'room-id': string }> }>;
const originalFetch = global.fetch;

beforeAll(async () => {
  global.fetch = mockFetch;
  const mod = await import('@/app/game/[room-id]/page');
  GamePage = mod.default;
});

afterAll(() => { global.fetch = originalFetch; });

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Build a minimal Room object for a given status. */
function buildRoom(
  status: string,
  overrides: Partial<{
    code: string;
    player_count: 6 | 8;
    card_removal_variant: string;
  }> = {}
) {
  return {
    id: 'room-uuid-1',
    code: overrides.code ?? 'ABC123',
    invite_code: 'invite-hex-1234567890abcdef',
    host_user_id: 'host-uuid',
    player_count: overrides.player_count ?? 6,
    card_removal_variant: overrides.card_removal_variant ?? 'remove_7s',
    status,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

/** Helper to build resolved params promise. */
function makeParams(roomId: string): Promise<{ 'room-id': string }> {
  return Promise.resolve({ 'room-id': roomId });
}

// The room load starts in the render this flushes, so call it once after render before timing anything.
async function _advanceTime(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSpectatorToken = null;
  lastMockWsInstance = null;
  mockGameSocket = null;
  mockReconnect = null;
  mockGetGameSummary.mockResolvedValue({
    roomCode: 'ABC123',
    winner: 1,
    tiebreakerWinner: null,
    scores: { team1: 5, team2: 3 },
    variant: 'remove_7s',
    declaredSuits: [
      { halfSuitId: 'low_s', teamId: 1, declaredBy: 'p1' },
      { halfSuitId: 'high_s', teamId: 2, declaredBy: 'p2' },
    ],
    mvpPlayerId: 'p1',
    playerSummaries: [
      {
        playerId: 'p1',
        displayName: 'Alice',
        avatarId: null,
        teamId: 1,
        isBot: false,
        isGuest: false,
        declarationAttempts: 1,
        declarationSuccesses: 1,
        declarationFailures: 0,
        askAttempts: 2,
        askSuccesses: 2,
        askFailures: 0,
        repeatedAskAttempts: 0,
        cardsWonFromOpponents: 2,
        mostTargetedOpponentId: 'p2',
        mostTargetedOpponentAskCount: 2,
        averageMoveTimeMs: 5900,
      },
      {
        playerId: 'p2',
        displayName: 'Bob',
        avatarId: null,
        teamId: 2,
        isBot: false,
        isGuest: false,
        declarationAttempts: 0,
        declarationSuccesses: 0,
        declarationFailures: 0,
        askAttempts: 1,
        askSuccesses: 0,
        askFailures: 1,
        repeatedAskAttempts: 1,
        cardsWonFromOpponents: 0,
        mostTargetedOpponentId: 'p1',
        mostTargetedOpponentAskCount: 1,
        averageMoveTimeMs: 4200,
      },
    ],
  });
});

// ---------------------------------------------------------------------------
// Loading state
// ---------------------------------------------------------------------------

describe('GamePage lobby handoff', () => {
  const room = { code: 'ABC123', player_count: 8, card_removal_variant: 'remove_2s' } as const;

  it.each([false, true])('opens the authenticated socket on confirmation (guest %s), then looks up the room on re-entry', async isGuest => {
    mockReconnect = {
      status: 'ready', sessionId: 'p1', bearerToken: 'test-seat-token', isGuest,
      displayName: 'Ada', errorMessage: null, retry: jest.fn(),
    };
    mockGetRoomByCode.mockReturnValue(new Promise(() => {}));
    queueOpeningDeal(room);
    const { unmount } = render(<GamePage params={makeParams(room.code)} />, { reactStrictMode: true });

    await waitFor(() => expect(lastMockWsInstance).not.toBeNull());
    const url = new URL(lastMockWsInstance!.url);
    expect(url.pathname).toBe('/ws/game/ABC123');
    expect(url.searchParams.get('token')).toBe('test-seat-token');
    expect(url.searchParams.get('guestRecoveryKey')).toBe(isGuest ? mockGuestSession.sessionId : null);
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
    act(() => sendWsMessage({ type: 'closing', code: 4003, reason: 'Player not in game' }));
    expect(screen.getByTestId('game-already-started')).toBeVisible();

    unmount();
    lastMockWsInstance = null;
    render(<GamePage params={makeParams(room.code)} />);
    await waitFor(() => expect(mockGetRoomByCode).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('game-loading')).toBeVisible();
    expect(lastMockWsInstance).toBeNull();
  });

  it('returns to the lobby if a rematch is waiting when the game socket opens', async () => {
    queueOpeningDeal(room);
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('waiting') });
    render(<GamePage params={makeParams(room.code)} />);
    await waitFor(() => expect(lastMockWsInstance).not.toBeNull());
    act(() => sendWsMessage({ type: 'closing', code: 4005, reason: 'Game not started' }));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/room/ABC123'));
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(1);
  });

  it('ignores a superseded route while taking the handoff', async () => {
    let resolveOldRoute!: (params: { 'room-id': string }) => void;
    const oldRoute = new Promise<{ 'room-id': string }>(resolve => { resolveOldRoute = resolve; });
    const { rerender } = render(<GamePage params={oldRoute} />);
    queueOpeningDeal(room);
    rerender(<GamePage params={makeParams(room.code)} />);
    await waitFor(() => expect(lastMockWsInstance).not.toBeNull());
    await act(async () => resolveOldRoute({ 'room-id': 'OLD123' }));
    expect(new URL(lastMockWsInstance!.url).pathname).toBe('/ws/game/ABC123');
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
  });

  it('reads the room if the game disappears during the handoff', async () => {
    queueOpeningDeal(room);
    const { ApiError } = await import('@/lib/api');
    mockGetRoomByCode.mockRejectedValue(new ApiError(404, 'Room not found'));
    render(<GamePage params={makeParams(room.code)} />);
    await waitFor(() => expect(lastMockWsInstance).not.toBeNull());
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
    act(() => sendWsMessage({ type: 'closing', code: 4004, reason: 'Room not found' }));
    expect(await screen.findByTestId('not-found-view')).toBeVisible();
  });
});

describe('GamePage — loading state', () => {
  it('renders the loading spinner before the API resolves', async () => {
    // Keep the API pending indefinitely.
    mockGetRoomByCode.mockReturnValue(new Promise(() => {}));

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-loading')).toBeTruthy();
    });
  });
});

// ---------------------------------------------------------------------------
// Invalid format
// ---------------------------------------------------------------------------

describe('GamePage — invalid format', () => {
  it('shows "Invalid Room Code" for a 3-char code', async () => {
    render(<GamePage params={makeParams('ABC')} />);

    await waitFor(() => {
      expect(screen.getByTestId('invalid-format-view')).toBeTruthy();
    });
    expect(screen.getByText('Invalid Room Code')).toBeTruthy();
    // API should not be called for invalid formats
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
  });

  it('shows "Invalid Room Code" for an empty string', async () => {
    render(<GamePage params={makeParams('')} />);

    await waitFor(() => {
      expect(screen.getByTestId('invalid-format-view')).toBeTruthy();
    });
  });

  it('shows "Invalid Room Code" for a code with special characters', async () => {
    render(<GamePage params={makeParams('AB!@#$')} />);

    await waitFor(() => {
      expect(screen.getByTestId('invalid-format-view')).toBeTruthy();
    });
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Room not found
// ---------------------------------------------------------------------------

describe('GamePage — room not found', () => {
  it('shows "Room Not Found" when API returns 404', async () => {
    const { ApiError } = await import('@/lib/api');
    mockGetRoomByCode.mockRejectedValue(new ApiError(404, 'Room not found'));

    render(<GamePage params={makeParams('XYZ999')} />);

    await waitFor(() => {
      expect(screen.getByTestId('not-found-view')).toBeTruthy();
    });
    expect(screen.getByText('Room Not Found')).toBeTruthy();
  });

  it('keeps loading and retries after an HTTP 500 instead of "Something Went Wrong"', async () => {
    const { ApiError } = await import('@/lib/api');
    mockGetRoomByCode.mockRejectedValue(new ApiError(500, 'Internal server error'));

    jest.useFakeTimers();
    try {
      render(<GamePage params={makeParams('ABC123')} />);
      await _advanceTime(0);
      await _advanceTime(1000);

      expect(mockGetRoomByCode).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('game-loading')).toBeTruthy();
      expect(screen.queryByTestId('generic-error-view')).toBeNull();
    } finally {
      cleanup();
      jest.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// While the backend is down (fake timers)
// ---------------------------------------------------------------------------

describe('GamePage — while the backend is down', () => {
  const WAKING_LINE = 'Waking up the table… this can take up to a minute.';

  beforeEach(() => {
    // clearAllMocks keeps queued once-values, so an unconsumed one would leak into the next test.
    mockGetRoomByCode.mockReset();
    jest.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });

  it.each(['session', 'socket'])('keeps retrying a confirmed handoff stalled on the %s after the 60 s notice', async stalled => {
    const retry = jest.fn();
    const ready: ReconnectResult = {
      status: 'ready', sessionId: 'p1', bearerToken: 'seat-token', isGuest: false,
      displayName: 'Ada', errorMessage: null, retry,
    };
    mockReconnect = stalled === 'session' ? { ...ready, status: 'reconnecting', bearerToken: null } : ready;
    queueOpeningDeal({ code: 'ABC123', player_count: 6, card_removal_variant: 'remove_7s' });
    const params = makeParams('ABC123');
    const { rerender } = render(<GamePage params={params} />);
    await _advanceTime(0);
    await _advanceTime(59_999);
    expect(screen.queryByTestId('server-unreachable-view')).toBeNull();
    await _advanceTime(1);
    expect(screen.getByTestId('server-unreachable-view')).toBeVisible();

    if (stalled === 'session') {
      expect(lastMockWsInstance).toBeNull();
      mockReconnect = { ...ready, status: 'error', bearerToken: null };
      rerender(<GamePage params={params} />);
      await _advanceTime(1_000);
      expect(retry).toHaveBeenCalledTimes(1);
      mockReconnect = ready;
      rerender(<GamePage params={params} />);
    } else {
      const previous = lastMockWsInstance;
      expect(previous).not.toBeNull();
      await _advanceTime(22_000);
      expect(lastMockWsInstance).not.toBe(previous);
    }

    expect(screen.getByTestId('server-unreachable-view')).toBeVisible();
    act(() => {
      openWs();
      sendWsMessage(makeGameInit('p1', [makePlayer('p1', 'Ada', 1, 0)]));
    });
    expect(screen.queryByTestId('server-unreachable-view')).toBeNull();
    expect(screen.getByTestId('game-view')).toBeVisible();
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
  });

  it('loads the game once the room fetch succeeds, never showing "Something Went Wrong"', async () => {
    mockGetRoomByCode
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ room: buildRoom('in_progress') });

    render(<GamePage params={makeParams('ABC123')} />);
    await _advanceTime(0);
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('generic-error-view')).toBeNull();

    await _advanceTime(1000);
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('generic-error-view')).toBeNull();

    await _advanceTime(2000);
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('generic-error-view')).toBeNull();
    expect(screen.getByTestId('game-view')).toBeTruthy();
  });

  it('shows "Room Not Found" on a 404 and stops retrying', async () => {
    const { ApiError } = await import('@/lib/api');
    mockGetRoomByCode.mockRejectedValue(new ApiError(404, 'Room not found'));

    render(<GamePage params={makeParams('XYZ999')} />);
    await _advanceTime(0);
    expect(screen.getByTestId('not-found-view')).toBeTruthy();

    await _advanceTime(60_000);
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('not-found-view')).toBeTruthy();
  });

  it('shows the waking line while it retries, then the unreachable view at 60 s, and keeps retrying', async () => {
    mockGetRoomByCode.mockRejectedValue(new TypeError('Failed to fetch'));

    render(<GamePage params={makeParams('ABC123')} />);
    await _advanceTime(0);
    await _advanceTime(2000);
    expect(screen.getByTestId('game-loading')).toBeTruthy();
    expect(screen.getByText(WAKING_LINE)).toBeTruthy();

    await _advanceTime(57_999);
    expect(screen.queryByTestId('server-unreachable-view')).toBeNull();

    await _advanceTime(1);
    const view = screen.getByTestId('server-unreachable-view');
    fireEvent.click(within(view).getByRole('button', { name: 'Back to Home' }));
    expect(mockPush).toHaveBeenCalledWith('/');

    const callsAt60s = mockGetRoomByCode.mock.calls.length;
    await _advanceTime(10_000);
    expect(mockGetRoomByCode.mock.calls.length).toBeGreaterThan(callsAt60s);
  });

  it('gives a fresh invitee a way home from a game in progress', async () => {
    mockReconnect = { status: 'no_session', sessionId: null, bearerToken: null, isGuest: false, displayName: null, errorMessage: null, retry: jest.fn() };
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await _advanceTime(0);
    expect(screen.getByRole('heading', { name: 'Game already started' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
    expect(mockPush).toHaveBeenCalledWith('/');
  });

  it('shows the late-arrival screen only after the game socket confirms the visitor has no seat', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await _advanceTime(0);
    expect(lastMockWsInstance).not.toBeNull();
    expect(screen.queryByTestId('game-already-started')).toBeNull();
    act(() => sendWsMessage({ type: 'closing', code: 4003, reason: 'Player not in game' }));
    expect(screen.getByTestId('game-already-started')).toBeVisible();
    expect(screen.queryByTestId('game-view')).toBeNull();
  });

  it.each<ReconnectResult['status']>(['reconnecting', 'no_session'])(
    'never retries the session check while it reports %s',
    async (status) => {
      const retry = jest.fn();
      mockReconnect = {
        status,
        sessionId: null,
        bearerToken: null,
        isGuest: false,
        displayName: null,
        errorMessage: null,
        retry,
      };
      mockGetRoomByCode.mockReturnValue(new Promise(() => {}));

      render(<GamePage params={makeParams('ABC123')} />);
      await _advanceTime(0);
      await _advanceTime(60_000);

      expect(retry).not.toHaveBeenCalled();
    },
  );

  it('retries the session check from error on the backoff schedule, and restarts the schedule after ready', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    const retry = jest.fn();
    mockReconnect = {
      status: 'error',
      sessionId: null,
      bearerToken: null,
      isGuest: false,
      displayName: null,
      errorMessage: 'Could not connect to the server.',
      retry,
    };
    mockGetRoomByCode.mockReturnValue(new Promise(() => {}));
    const params = makeParams('ABC123');
    const { rerender } = render(<GamePage params={params} />);
    // One render per status, as the real hook reports them, so the retry effect sees every step.
    const goThrough = (...statuses: ReconnectResult['status'][]) => {
      for (const status of statuses) {
        mockReconnect = { ...mockReconnect!, status };
        rerender(<GamePage params={params} />);
      }
    };

    await _advanceTime(0);
    await _advanceTime(999);
    expect(retry).not.toHaveBeenCalled();
    await _advanceTime(1);
    expect(retry).toHaveBeenCalledTimes(1);

    goThrough('loading', 'reconnecting', 'error');
    await _advanceTime(1999);
    expect(retry).toHaveBeenCalledTimes(1);
    await _advanceTime(1);
    expect(retry).toHaveBeenCalledTimes(2);

    goThrough('loading', 'reconnecting', 'ready');
    await _advanceTime(60_000);
    expect(retry).toHaveBeenCalledTimes(2);

    goThrough('reconnecting', 'error');
    await _advanceTime(999);
    expect(retry).toHaveBeenCalledTimes(2);
    await _advanceTime(1);
    expect(retry).toHaveBeenCalledTimes(3);
    random.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Status-based redirects
// ---------------------------------------------------------------------------

describe('GamePage — lobby redirect for waiting/starting rooms', () => {
  it('redirects to /room/<CODE> when room.status is "waiting"', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('waiting') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/room/ABC123');
    });
  });

  it.each(['waiting', 'in_progress'] as const)('follows the saved %s status after an interrupted opening', async status => {
    jest.useFakeTimers();
    try {
      mockGetRoomByCode.mockResolvedValueOnce({ room: buildRoom('starting') })
        .mockResolvedValueOnce({ room: buildRoom(status) });
      render(<GamePage params={makeParams('ABC123')} />);
      await _advanceTime(0);
      expect(mockReplace).not.toHaveBeenCalled();
      await _advanceTime(1000);
      if (status === 'waiting') expect(mockReplace).toHaveBeenCalledWith('/room/ABC123');
      else expect(screen.getByTestId('game-view')).toBeTruthy();
    } finally {
      cleanup();
      jest.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Cancelled room
// ---------------------------------------------------------------------------

describe('GamePage — cancelled room', () => {
  it('shows "Game Cancelled" state for cancelled rooms', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('cancelled') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('cancelled-view')).toBeTruthy();
    });
    expect(screen.getByText('Game Cancelled')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Abandoned room
// ---------------------------------------------------------------------------

describe('GamePage — abandoned room', () => {
  it('shows "Game Abandoned" state for abandoned rooms', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('abandoned') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('abandoned-view')).toBeTruthy();
    });
    expect(screen.getByText('Game Abandoned')).toBeTruthy();
  });

  it('switches to the abandoned state when the server dissolves an all-bot game', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });

    act(() => openWs());

    act(() => sendWsMessage({ type: 'room_dissolved', reason: 'all_bots' }));

    await waitFor(() => {
      expect(screen.getByTestId('abandoned-view')).toBeTruthy();
    });
    expect(screen.getByText(/bot-only game was ended automatically/i)).toBeTruthy();
  });

  it('switches to the abandoned state when the server rejects the socket with GAME_ABANDONED', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });

    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    act(() => openWs());
    act(() => sendWsMessage({ type: 'error', code: 'GAME_ABANDONED', message: 'Game was abandoned' }));
    act(() => sendWsMessage({ type: 'closing', code: 4005, reason: 'Game abandoned' }));

    await waitFor(() => expect(screen.getByTestId('abandoned-view')).toBeTruthy());
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Completed room
// ---------------------------------------------------------------------------

describe('GamePage — completed room', () => {
  it('shows "Game Over" state for completed rooms', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-completed-view')).toBeTruthy();
    });
    expect(await screen.findByRole('heading', {name: /team 1 wins/i})).toBeTruthy();
    await waitFor(() => {
      expect(mockGetGameSummary).toHaveBeenLastCalledWith('ABC123', expect.any(Function));
    });
  });

  it('loads the results again with a new token, and keeps the old ones until the new ones arrive', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });
    const session = { sessionId: 'me', isGuest: true, displayName: 'Me', errorMessage: null, refusal: null, retry: jest.fn() };
    const _as = (bearerToken: string | null) => {
      mockReconnect = { ...session, status: bearerToken ? 'ready' : 'reconnecting', bearerToken };
    };
    const first = await mockGetGameSummary();
    mockGetGameSummary.mockClear();
    _as(null);
    const { rerender } = render(<GamePage params={makeParams('ABC123')} />);
    const _next = (bearerToken: string | null) => act(async () => {
      _as(bearerToken);
      rerender(<GamePage params={makeParams('ABC123')} />);
    });
    expect(await screen.findByRole('heading', { name: /team 1 wins/i })).toBeVisible();
    expect(mockGetGameSummary).toHaveBeenCalledTimes(1);

    let arrive: (summary: unknown) => void = () => {};
    mockGetGameSummary.mockReturnValue(new Promise(resolve => { arrive = resolve; }));
    await _next('new-token');
    expect(mockGetGameSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: /team 1 wins/i })).toBeVisible();
    await act(async () => arrive({ ...first, winner: 2, scores: { team1: 3, team2: 5 } }));
    expect(screen.getByRole('heading', { name: /team 2 wins/i })).toBeVisible();

    await _next(null);
    await _next('new-token');
    expect(mockGetGameSummary).toHaveBeenCalledTimes(2);
  });

  it('waits for the final score before announcing a result', async () => {
    mockGetGameSummary.mockReturnValue(new Promise(() => {}));
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-completed-view')).toBeTruthy();
    });
    expect(screen.getByText('Waiting for the final score…')).toBeTruthy();
    expect(screen.queryByTestId('final-score')).toBeNull();
    expect(screen.queryByTestId('result-tie')).toBeNull();
  });

  it('falls back to game summary data for final score and half-suit tally', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('score-team1').textContent).toBe('5');
    });
    expect(screen.getByTestId('score-team2').textContent).toBe('3');
    expect(screen.getByLabelText('Low Spades: Team 1')).toBeTruthy();
    expect(screen.getByLabelText('High Spades: Team 2')).toBeTruthy();
  });

  it('renders the ask stats table once the completed-game summary loads', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('ask-stats-table')).toBeTruthy();
    });
    expect(screen.getByTestId('match-mvp-card')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Active game view (in_progress)
// ---------------------------------------------------------------------------

describe('GamePage — in_progress game view', () => {
  beforeEach(() => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
  });

  it('renders the game view container', async () => {
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });
  });

  it.each(['hangup', 'bot takeover'])('joins from the opted-in score header and releases voice on %s', async end => {
    mockReconnect = { status: 'ready', sessionId: 'me', bearerToken: 'account', isGuest: false, displayName: 'Me', errorMessage: null, retry: jest.fn() };
    const me = { ...makePlayer('me', 'Me', 1, 0), isGuest: false };
    const other = { ...makePlayer('other', 'Ada', 2, 1), isGuest: false };
    const init = makeGameInit('me', [me, other]);
    const local = { user_id: 'me', session_id: 'call-me', local: true, tracks: { audio: { state: 'playable' } } };
    const listeners = new Map<string, () => void>();
    const call = {
      participants: () => ({ local }),
      on: (event: string, callback: () => void) => listeners.set(event, callback),
      setLocalAudio: (on: boolean) => {
        local.tracks.audio.state = on ? 'playable' : 'off';
        listeners.get('participant-updated')?.();
      },
      startCamera: jest.fn().mockResolvedValue(undefined),
      join: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
    };
    mockJoinRoomVoice.mockResolvedValue({ roomUrl: 'test', meetingToken: 'test' });
    mockCreateVoiceCall.mockReturnValue(call);
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => { openWs(); sendWsMessage(init); });
    const header = within(screen.getByRole('banner'));
    expect(header.queryByRole('button', { name: /join voice/i })).toBeNull();
    act(() => sendWsMessage({ ...init, gameState: { ...init.gameState, voiceEnabled: true } }));
    const join = header.getByRole('button', { name: 'Join voice with microphone on' });
    expect(await header.findByRole('meter')).toHaveClass('text-emerald-400');
    expect(join).toHaveAccessibleDescription('56 min of 60 min left this month');
    expect(header.getByTestId('game-menu-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(mockJoinRoomVoice).not.toHaveBeenCalled();
    expect(call.startCamera).not.toHaveBeenCalled();
    fireEvent.click(join);
    const mute = await header.findByRole('button', { name: 'Mute microphone' });
    expect(header.getByRole('button', { name: 'Leave voice' })).toHaveAccessibleDescription('56 min of 60 min left this month');
    expect(mute).not.toHaveAttribute('aria-describedby');
    expect(screen.getByTestId('voice-audio-layer')).toBeInTheDocument();
    expect(screen.getByTestId('voice-seat-indicators')).toBeVisible();
    fireEvent.click(mute);
    fireEvent.click(header.getByRole('button', { name: 'Unmute microphone' }));
    expect(header.getByRole('button', { name: 'Mute microphone' })).toBeVisible();
    if (end === 'hangup') {
      fireEvent.click(header.getByRole('button', { name: 'Leave voice' }));
      await header.findByRole('button', { name: 'Join voice with microphone on' });
    } else {
      await act(async () => sendWsMessage({ type: 'game_players', players: [me, { ...other, isBot: true }] }));
      expect(header.queryByRole('button', { name: /join voice|leave voice|mute microphone/i })).toBeNull();
    }
    expect(call.destroy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('voice-audio-layer')).toBeNull();
  });

  it('lets an eligible guest keep playing or start Google sign-in for voice', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.history.replaceState(null, '', '/game/ABC123');
    mockSignInWithOAuth.mockResolvedValue({ data: {}, error: null });
    mockReconnect = { status: 'ready', sessionId: 'me', bearerToken: 'guest', isGuest: true, displayName: 'Me', errorMessage: null, retry: jest.fn() };
    const guest = makePlayer('me', 'Me', 1, 0);
    const member = { ...makePlayer('other', 'Ada', 2, 1), isGuest: false };
    const secondMember = { ...makePlayer('another', 'Lin', 1, 2), isGuest: false };
    const init = makeGameInit('me', [guest, member]);
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => { openWs(); sendWsMessage(init); });
    expect(screen.queryByRole('button', { name: 'Sign in for voice' })).toBeNull();
    act(() => sendWsMessage({ ...init, gameState: { ...init.gameState, voiceEnabled: true } }));
    expect(screen.queryByRole('button', { name: 'Sign in for voice' })).toBeNull();
    act(() => sendWsMessage({ type: 'game_players', players: [guest, member, secondMember] }));
    const signIn = screen.getByRole('button', { name: 'Sign in for voice' });
    fireEvent.click(signIn);
    const dialog = screen.getByRole('dialog', { name: 'Voice chat' });
    expect(dialog).toHaveAccessibleDescription(/talk in the next room you join/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep playing' }));
    expect(dialog).not.toBeVisible();
    expect(mockSignInWithOAuth).not.toHaveBeenCalled();
    fireEvent.click(signIn);
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Sign in with Google' })));
    expect(mockSignInWithOAuth).not.toHaveBeenCalled();
    open.mockReturnValue({ close: jest.fn() } as unknown as Window);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Sign in with Google' })));
    expect(mockSignInWithOAuth).toHaveBeenCalledWith({
      provider: 'google',
      options: { redirectTo: new URL('/auth/callback', window.location.origin).href, skipBrowserRedirect: true },
    });
    open.mockRestore();
    window.history.replaceState(null, '', '/');
    expect(screen.queryByRole('button', { name: /join voice/i })).toBeNull();
    expect(mockJoinRoomVoice).not.toHaveBeenCalled();
  });

  it('opens browser sign-in for an Android guest at a voice table', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, NEXT_PUBLIC_BUILD_TARGET: 'android' });
    try {
      mockReconnect = { status: 'ready', sessionId: 'me', bearerToken: 'guest', isGuest: true, displayName: 'Me', errorMessage: null, retry: jest.fn() };
      const init = makeGameInit('me', [
        makePlayer('me', 'Me', 1, 0),
        { ...makePlayer('other', 'Ada', 2, 1), isGuest: false },
        { ...makePlayer('another', 'Lin', 1, 2), isGuest: false },
      ]);
      render(<GamePage params={makeParams('ABC123')} />);
      await screen.findByTestId('game-view');
      act(() => { openWs(); sendWsMessage({ ...init, gameState: { ...init.gameState, voiceEnabled: true } }); });
      const link = screen.getByRole('link', { name: 'Sign in for voice' });
      expect(new URL(link.getAttribute('href')!).pathname).toBe('/settings');
      expect(link).toHaveAttribute('target', '_blank');
      expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
    } finally {
      env.restore();
    }
  });

  describe('at a voice table, a player who is not known to be an adult', () => {
    let safety: jest.SpyInstance;
    const refresh = jest.fn().mockResolvedValue(undefined);
    const _as = (state: Partial<Safety.SafetyValue>) => { safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, refresh, ...state }); };
    const _openTable = async (isGuest: boolean) => {
      mockReconnect = { status: 'ready', sessionId: 'me', bearerToken: 'token', isGuest, displayName: 'Me', errorMessage: null, retry: jest.fn() };
      const init = makeGameInit('me', [
        { ...makePlayer('me', 'Me', 1, 0), isGuest },
        { ...makePlayer('other', 'Ada', 2, 1), isGuest: false },
        { ...makePlayer('another', 'Lin', 1, 2), isGuest: false },
      ]);
      render(<GamePage params={makeParams('ABC123')} />);
      await screen.findByTestId('game-view');
      act(() => { openWs(); sendWsMessage({ ...init, gameState: { ...init.gameState, voiceEnabled: true } }); });
    };
    beforeEach(() => refresh.mockClear());
    afterEach(() => safety.mockRestore());

    it.each([['guest', true], ['member', false]] as const)('sees nothing about voice as a teenage %s', async (_kind, isGuest) => {
      _as({ ageGroup: '13_to_17' });
      await _openTable(isGuest);
      expect(screen.queryByRole('button', { name: /voice/i })).toBeNull();
      expect(within(screen.getByRole('banner')).queryByText(/voice/i)).toBeNull();
      expect(screen.queryByTestId('voice-audio-layer')).toBeNull();
      fireEvent.click(screen.getByTestId('game-menu-toggle'));
      fireEvent.click(screen.getByRole('button', { name: 'Players' }));
      const list = within(screen.getByRole('dialog', { name: 'Players' }));
      expect(list.getByRole('button', { name: 'Report Ada' })).toBeVisible();
      expect(list.queryByRole('button', { name: /^Mute/ })).toBeNull();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('is checked again when the first check failed', async () => {
      _as({ ageGroup: null });
      await _openTable(false);
      expect(screen.queryByRole('button', { name: /voice/i })).toBeNull();
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  it.each([1, 2] as const)('shows team %i first for a player on that team', async (teamId) => {
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => openWs());
    const init = makeGameInit('me', [makePlayer('me', 'Me', teamId, 0)]);
    init.gameState.scores = { team1: 2, team2: 1 };
    act(() => sendWsMessage(init));

    const score = screen.getByTestId('game-score');
    expect([...score.querySelectorAll('strong')].map((el) => el.textContent)).toEqual(
      teamId === 1 ? ['2', '1'] : ['1', '2'],
    );
  });

  it('keeps the in-game error when a seated player misses the rematch', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => {
      openWs();
      sendWsMessage(makeGameInit('me', [makePlayer('me', 'Me', 1, 0)]));
      sendWsMessage({ type: 'rematch_starting', roomCode: 'ABC123' });
      sendWsMessage({ type: 'closing', code: 4003, reason: 'Player not in game' });
    });
    expect(screen.queryByTestId('game-already-started')).toBeNull();
    expect(screen.getByTestId('ws-error-banner')).toBeVisible();
  });

  it('lets a player cancel, then abandon from the menu and go home after confirmation', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    render(<GamePage params={makeParams('ABC123')} />);
    const menu = await screen.findByTestId('game-menu-toggle');
    act(() => {
      openWs();
      sendWsMessage(makeGameInit('me', [makePlayer('me', 'Me', 1, 0)]));
    });
    const send = jest.spyOn(lastMockWsInstance!, 'send');
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole('button', { name: 'Abandon game' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Abandon this game?' });
    expect(dialog).toHaveAccessibleDescription('You can’t return to this game.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep playing' }));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole('button', { name: 'Abandon game' }));
    const confirm = within(dialog).getByRole('button', { name: 'Abandon game' });
    fireEvent.click(confirm);
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'abandon_game' }));
    expect(confirm).toBeDisabled();
    expect(mockReplace).not.toHaveBeenCalled();
    act(() => sendWsMessage({ type: 'closing', code: 4014, reason: 'You abandoned this game' }));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/'));
    expect(localStorage.getItem('literati_room_ABC123')).toBeNull();
  });

  it('tells a player whose place was taken away that they cannot join rooms', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-menu-toggle');
    act(() => {
      openWs();
      sendWsMessage(makeGameInit('me', [makePlayer('me', 'Me', 1, 0)]));
    });
    act(() => sendWsMessage({ type: 'closing', code: 4016, reason: 'Suspended' }));
    expect(await screen.findByTestId('safety-stop-view')).toHaveTextContent("You can't join rooms right now");
  });

  it('tells that player that they can join rooms again once the suspension is over', async () => {
    const stop = jest.spyOn(Safety, 'useSafetyStop').mockImplementation(stopCode => stopCode === 4016);
    try {
      render(<GamePage params={makeParams('ABC123')} />);
      await screen.findByTestId('game-menu-toggle');
      act(() => {
        openWs();
        sendWsMessage(makeGameInit('me', [makePlayer('me', 'Me', 1, 0)]));
      });
      act(() => sendWsMessage({ type: 'closing', code: 4016, reason: 'Suspended' }));
      const view = await screen.findByTestId('safety-stop-view');
      expect(view).toHaveTextContent('You can join rooms again');
      expect(view).not.toHaveTextContent("You can't join rooms right now");
    } finally { stop.mockRestore(); }
  });

  it('opens game controls from the header and closes them with Escape', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    const button = await screen.findByTestId('game-menu-toggle');
    expect(screen.queryByTestId('bot-speed-slider')).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('ws-status-indicator')).toBeVisible();
    act(() => {
      openWs();
      sendWsMessage(makeGameInit('me', [makePlayer('me', 'Me', 1, 0)]));
    });
    expect(screen.queryByText('Connected')).toBeNull();
    expect(screen.queryByTestId('ws-status-indicator')).toBeNull();
    const slider = screen.getByTestId('bot-speed-slider');
    expect(slider).toBeVisible();
    expect(slider).toHaveAttribute('min', '6000');
    expect(slider).toHaveAttribute('max', '10000');
    expect(slider).toHaveValue('6000');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('bot-speed-slider')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('does NOT render the turn indicator when no game state is available', async () => {
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });
    expect(screen.queryByTestId('turn-indicator')).toBeNull();
  });

  it('renders the game table center', async () => {
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-table-center')).toBeTruthy();
    });
  });

  it('renders declared books in the correct half of the center table', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit('player-me', [
        makePlayer('player-me', 'Me', 1, 0),
        makePlayer('p2', 'Alice', 1, 2),
        makePlayer('p3', 'Bob', 1, 4),
        makePlayer('p4', 'Carol', 2, 1),
        makePlayer('p5', 'Dave', 2, 3),
        makePlayer('p6', 'Eve', 2, 5),
      ]),
      gameState: {
        status: 'active',
        currentTurnPlayerId: 'player-me',
        scores: { team1: 1, team2: 1 },
        lastMove: null,
        winner: null,
        tiebreakerWinner: null,
        declaredSuits: [
          { halfSuitId: 'low_s', teamId: 1, declaredBy: 'player-me' },
          { halfSuitId: 'high_h', teamId: 2, declaredBy: 'p4' },
        ],
      },
    }));

    await waitFor(() => {
      expect(screen.getByTestId('declared-books-table')).toBeTruthy();
    });

    expect(within(screen.getByTestId('table-books-team1')).getByTestId('table-book-low_s')).toBeTruthy();
    expect(within(screen.getByTestId('table-books-team2')).getByTestId('table-book-high_h')).toBeTruthy();
    expect(within(screen.getByTestId('table-book-low_s')).getByLabelText('A of Spades')).toBeTruthy();
    expect(within(screen.getByTestId('table-book-high_h')).getByLabelText('K of Hearts')).toBeTruthy();
    expect(within(screen.getByTestId('table-books-team1')).queryByTestId('table-book-high_h')).toBeNull();
    expect(within(screen.getByTestId('table-books-team2')).queryByTestId('table-book-low_s')).toBeNull();
  });

  it('renders the player hand area footer', async () => {
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('player-hand-area')).toBeTruthy();
    });
  });

  it('renders the circular game table with all players', async () => {
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('circular-game-table')).toBeTruthy();
    });
  });

  it('clears a visible turn timer as soon as ask_result arrives', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit('player-me', [
        makePlayer('player-me', 'Me', 1, 0),
        makePlayer('p2', 'Alice', 1, 2),
        makePlayer('p3', 'Bob', 1, 4),
        makePlayer('p4', 'Carol', 2, 1),
        makePlayer('p5', 'Dave', 2, 3),
        makePlayer('p6', 'Eve', 2, 5),
      ]),
      gameState: {
        status: 'active',
        currentTurnPlayerId: 'player-me',
        scores: { team1: 0, team2: 0 },
        lastMove: null,
        winner: null,
        tiebreakerWinner: null,
        declaredSuits: [],
      },
    }));

    const futureExpiry = Date.now() + 30_000;
    act(() => sendWsMessage({
      type: 'turn_timer',
      playerId: 'player-me',
      durationMs: 30_000,
      expiresAt: futureExpiry,
    }));

    await waitFor(() => {
      expect(screen.getByTestId('countdown-timer')).toBeTruthy();
      expect(screen.getByTestId('countdown-timer-label').textContent).toBe('Your turn');
    });

    act(() => sendWsMessage({
      type: 'ask_result',
      askerId: 'player-me',
      targetId: 'p4',
      cardId: '5_h',
      success: false,
      newTurnPlayerId: 'p4',
      lastMove: 'Me asked Carol for 5♥ — did not get it',
    }));

    await waitFor(() => {
      expect(screen.queryByTestId('countdown-timer')).toBeNull();
    });
  });

  it.each([6000, 8000, 10000])('keeps the last ask in the ribbon after the denial clears at bot speed %i ms', async delay => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });

    act(() => openWs());
    const roster = [
      makePlayer('player-me', 'Me', 1, 0),
      makePlayer('p2', 'Alice', 1, 2),
      makePlayer('p3', 'Bob', 1, 4),
      makePlayer('p4', 'Carol', 2, 1),
      makePlayer('p5', 'Dave', 2, 3),
      makePlayer('p6', 'Eve', 2, 5),
    ];
    const init = makeGameInit('player-me', roster);
    act(() => sendWsMessage({ ...init, gameState: { ...init.gameState, botDelayMs: delay, lastMove: 'Previous ask' } }));

    await waitFor(() => {
      expect(screen.getAllByTestId('game-player-seat').length).toBeGreaterThan(0);
    });

    jest.useFakeTimers();
    try {
      act(() => sendWsMessage({
        type: 'ask_result',
        askerId: 'player-me',
        targetId: 'p4',
        cardId: '5_h',
        success: false,
        newTurnPlayerId: 'p4',
        lastMove: 'Me asked Carol for 5♥ — denied',
      }));

      act(() => {
        jest.advanceTimersByTime(20);
      });

      expect(screen.getByTestId('ask-speech-bubble-overlay')).toBeTruthy();
      expect(screen.getByTestId('ask-speech-bubble-text').textContent).toBe(
        'Carol, cue the 5♥, darling.',
      );
      const banner = screen.getByTestId('last-move-display');
      expect(banner.textContent).toBe('Me asked Carol for 5♥ - ?');
      expect(banner.querySelector('[data-ask-result]')).toBeNull();
      expect(playAskFail).not.toHaveBeenCalled();
      const fan = screen.getByLabelText('Requested cards');
      expect(fan).toHaveTextContent('5');
      const recipient = document.querySelector('.asked-seat');
      expect(recipient).toHaveAttribute('data-player-id', 'p4');
      expect(recipient).toHaveClass('animate-seat-glow');
      expect(recipient).toContainElement(screen.getByTestId('asked-ring'));
      expect(screen.queryByTestId('ask-denied-animation')).toBeNull();

      const checkMs = Math.round(delay / 3);
      await _advanceTime(checkMs);
      await _advanceTime(1);
      expect(screen.getByTestId('denied-speech-bubble-text')).toHaveTextContent(/\S/);
      expect(fan).toHaveTextContent('No');
      expect(banner).toHaveTextContent('Me asked Carol for 5♥ — denied');
      expect(banner.querySelector('[data-ask-result="denied"]')).toBeInTheDocument();
      expect(playAskFail).not.toHaveBeenCalled();
      expect(screen.queryByTestId('ask-speech-bubble-overlay')).toBeNull();

      await _advanceTime(410);
      const centerCard = fan.querySelector<HTMLElement>('.denied-card-exit')!;
      const seatCard = screen.getByTestId('ask-denied-card');
      expect(centerCard).toBeInTheDocument();
      expect(seatCard).toHaveClass('denied-card-exit');
      expect(seatCard.style.getPropertyValue('--denial-ms')).toBe(centerCard.style.getPropertyValue('--denial-ms'));
      expect(seatCard).toBeVisible();
      act(() => sendWsMessage({ type: 'game_state', state: {
        ...init.gameState, currentTurnPlayerId: 'p4', lastMove: 'Me asked Carol for 5♥ — denied',
      } }));
      const denialMs = Number.parseFloat(centerCard.style.getPropertyValue('--denial-ms'));
      const replyMs = 400;
      expect(checkMs + replyMs + denialMs - 440).toBe(delay - 1000);
      await _advanceTime(denialMs);
      expect(screen.queryByLabelText('Requested cards')).toBeNull();
      expect(screen.queryByTestId('denied-speech-bubble-overlay')).toBeNull();
      expect(screen.queryByTestId('ask-denied-animation')).toBeNull();
      expect(banner).toHaveTextContent('Me asked Carol for 5♥ — denied');
      expect(document.querySelector('[data-player-id="p4"]')).toHaveAttribute('data-active-turn');

      act(() => sendWsMessage({ type: 'game_players', players: [...roster] }));
      act(() => { jest.advanceTimersByTime(20); });
      expect(screen.queryByTestId('ask-denied-animation')).toBeNull();

      act(() => sendWsMessage({
        type: 'ask_result', askerId: 'player-me', targetId: 'p4', cardId: '9_h',
        success: false, newTurnPlayerId: 'p4', lastMove: 'Me asked Carol for 9♥',
      }));
      act(() => { jest.advanceTimersByTime(20); });
      expect(screen.getByLabelText('Requested cards')).toHaveTextContent('9');
      expect(banner.textContent).toBe('Me asked Carol for 9♥ - ?');
      act(() => sendWsMessage(makeGameInit('player-me', roster)));
      expect(screen.queryByTestId('ask-denied-animation')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Deep-link: room ID is uppercased from URL
// ---------------------------------------------------------------------------

describe('GamePage — room code normalisation (deep-link)', () => {
  it('uppercases a lowercase room code from the URL parameter', async () => {
    mockGetRoomByCode.mockImplementation(async (code: string) => {
      // Verify that the code is uppercased before hitting the API
      expect(code).toBe('ABC123');
      return { room: buildRoom('in_progress', { code: 'ABC123' }) };
    });

    render(<GamePage params={makeParams('abc123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });
  });

  it('passes the normalised room code to getRoomByCode', async () => {
    mockGetRoomByCode.mockResolvedValue({
      room: buildRoom('in_progress', { code: 'DEF456' }),
    });

    render(<GamePage params={makeParams('def456')} />);

    await waitFor(() => {
      expect(mockGetRoomByCode).toHaveBeenCalledWith('DEF456', expect.any(AbortSignal), expect.any(Function));
    });
  });
});

// ---------------------------------------------------------------------------
// 8-player variant
// ---------------------------------------------------------------------------

describe('GamePage — 8-player in_progress game', () => {
  it('labels the table for an 8-player room', async () => {
    mockGetRoomByCode.mockResolvedValue({
      room: buildRoom('in_progress', { player_count: 8 }),
    });

    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-view')).toBeTruthy();
    });
    expect(screen.getByLabelText('Declared books table for a 4v4 game')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Game action availability
//
// These tests verify that the game controls (Declare button, card hand,
// AskCardModal, DeclareModal) are:
// • Available immediately after game_init is received
// • Available when the current player is on their turn, regardless of
// whether teammates/opponents are bots or humans
// • Available for both 6-player and 8-player game configurations
//
// The controls are gated exclusively on `isMyTurn`, derived from
// gameState.currentTurnPlayerId === myPlayerId.
// ---------------------------------------------------------------------------

/** Minimal GamePlayer for use in game_init payloads. */
function makePlayer(
  playerId: string,
  displayName: string,
  teamId: 1 | 2,
  seatIndex: number,
  opts: { isBot?: boolean; cardCount?: number; avatarId?: string } = {}
) {
  return {
    playerId,
    displayName,
    avatarId: opts.avatarId ?? null,
    teamId,
    seatIndex,
    cardCount: opts.cardCount ?? 5,
    isBot: opts.isBot ?? false,
    isGuest: true,
    isCurrentTurn: false,
  };
}

/** Build a game_init payload where myPlayerId is the current turn player. */
function makeGameInit(
  myPlayerId: string,
  players: ReturnType<typeof makePlayer>[],
  opts: { playerCount?: 6 | 8; variant?: string } = {}
) {
  return {
    type: 'game_init',
    myPlayerId,
    myHand: ['1_s', '3_h', '5_d', '6_c', '9_s'],
    players,
    gameState: {
      status: 'active',
      currentTurnPlayerId: myPlayerId, // it's MY turn
      scores: { team1: 0, team2: 0 },
      lastMove: null,
      winner: null,
      tiebreakerWinner: null,
      declaredSuits: [],
    },
    variant: opts.variant ?? 'remove_7s',
    playerCount: opts.playerCount ?? players.length,
  };
}

describe('queued ask animations', () => {
  it('plays the queued opening deal once, even if the seat reconnects', async () => {
    queueOpeningDeal({ code: 'ABC123', player_count: 6, card_removal_variant: 'remove_7s' });
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(lastMockWsInstance).not.toBeNull());
    const init = makeGameInit('me', [makePlayer('me', 'Me', 1, 0), makePlayer('p2', 'Alice', 2, 1)]);
    act(() => { openWs(); sendWsMessage(init); });
    expect(playDealSound).toHaveBeenCalledTimes(1);
    act(() => { sendWsMessage(init); });
    expect(playDealSound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['pt-BR', false], ['pt-BR', true, true],
    ['fr', false], ['fr', true, true],
    ['ja', true], ['ja', false],
    ['es', true, true], ['es', false, true],
    ['en', true], ['en', false],
    ['en', true, true], ['en', false, true],
    ['en', true, false, 'mango'],
    ['en', false, true, 'mango'],
  ] as const)('routes a single-card reply for a player in %s (success=%s, custom=%s, target=%s)', async (language, success, custom = false, target = 'elephant') => {
    await i18n.changeLanguage(language);
    mockReconnect = {
      status: 'ready', sessionId: 'me', bearerToken: 'voice-player-' + success, isGuest: true,
      displayName: 'Me', errorMessage: null, retry: jest.fn(),
    };
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    const { unmount } = render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    const targetAvatar = target === 'mango' ? 'avatar-14' : 'avatar-6';
    const init = makeGameInit('me', [
      makePlayer('me', 'Me', 1, 0, { avatarId: 'avatar-10' }),
      { ...makePlayer('p2', 'Alice', 2, 1, { avatarId: targetAvatar, isBot: !custom }),
        ...(custom && { isGuest: false, customTaunts: {
          given: [{ text: 'Enjoy the gift!', avatarId: targetAvatar, audioUrl: 'https://media.test/given.wav' }],
          denied: [{ text: 'Ask the elephant later!', avatarId: targetAvatar, audioUrl: 'https://media.test/denied.wav' }],
        } }),
      },
    ]);
    act(() => {
      openWs();
      sendWsMessage(init);
    });
    await screen.findByTestId('game-view');
    const start = jest.fn();
    jest.mocked(getTableAudioContext).mockReturnValue({
      currentTime: 0,
      decodeAudioData: async () => ({ duration: 0.1, numberOfChannels: 1, length: 4800 }),
      createGain: () => ({ gain: {}, connect() {}, disconnect() {} }),
      createBufferSource: () => ({
        onended: null as (() => void) | null,
        start() { start(); this.onended?.(); },
        connect() {}, disconnect() {}, stop() {},
      }),
    } as unknown as AudioContext);
    jest.useFakeTimers();
    try {
      act(() => sendWsMessage({
        type: 'ask_result', voiceEventId: custom && language === 'en' ? 'turn-j' : (success ? 'test-move' : 'test-move1'), serverTime: Date.now(),
        askerId: 'me', targetId: 'p2', cardId: '5_h', success,
        newTurnPlayerId: success ? 'me' : 'p2', lastMove: '5',
      }));
      await _advanceTime(20);
      expect(screen.getByTestId('ask-speech-bubble-overlay')).toBeInTheDocument();
      const askFolder = language === 'en' && (success || custom) ? 'ask-1' : 'ask';
      expect(mockFetch).toHaveBeenCalledWith(`/sounds/table/${language}/gecko/${askFolder}/5_h.mp3`);
      if (language === 'en' && success) expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent('Alice, pass the 5♥ up here?');
      if (language === 'pt-BR') expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent(/será que você tem o cinco de copas\?/i);
      if (language === 'fr') expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent('Alice, tu peux me passer le cinq de cœur ?');
      if (language === 'es') expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent('¿tienes el cinco de corazones en la mano?');
      expect(start).toHaveBeenCalledTimes(1);
      await _advanceTime(2000);
      await _advanceTime(1);
      expect(screen.getByTestId((success ? 'given' : 'denied') + '-speech-bubble-overlay')).toBeInTheDocument();
      const kind = success ? 'given' : 'denied';
      const text = screen.getByTestId(kind + '-speech-bubble-text').textContent!;
      if (custom && language === 'en') {
        expect(text).toBe(success ? 'Enjoy the gift!' : 'Ask the elephant later!');
        expect(mockFetch).toHaveBeenCalledWith(`https://media.test/${kind}.wav`);
        act(() => sendWsMessage({ type: 'game_players', players: init.players.map(player => ({ ...player })) }));
        await _advanceTime(1);
        expect(screen.getByTestId(kind + '-speech-bubble-text')).toHaveTextContent(text);
        expect(mockFetch.mock.calls.filter(([url]) => url === `https://media.test/${kind}.wav`)).toHaveLength(1);
        act(() => sendWsMessage({ type: 'game_delta', players: [{ playerId: 'p2', customTaunts: null }] }));
        await _advanceTime(1);
        expect(screen.queryByTestId(kind + '-speech-bubble-overlay')).toBeNull();
      } else if (target === 'mango' && language === 'en') {
        const folder = success ? 'given' : 'deny';
        const entry = Object.entries(mangoCaptions).find(([key, caption]) => key.startsWith(`mango/${folder}/`) && caption === text);
        expect(entry).toBeDefined();
        expect(mockFetch).toHaveBeenCalledWith(`/sounds/table/en/${entry![0]}.mp3`);
      } else if (target === 'mango') {
        expect(Array.from({ length: 9 }, (_, index) => i18n.t(`asks.reactions.${kind}_lines${index}`))).toContain(text);
      } else {
        const lines = { en: avatarReplies, ja: japaneseReplies, es: spanishReplies, fr: frenchVoices.cast, 'pt-BR': portugueseVoices }[language];
        const index = lines.elephant[kind].indexOf(text);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(mockFetch).toHaveBeenCalledWith(`/sounds/table/${language}/elephant/${success ? 'given' : 'deny'}/${kind}_lines${index}.mp3`);
      }
      expect(start).toHaveBeenCalledTimes(target === 'mango' && language !== 'en' ? 1 : 2);
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/table-voice'))).toBe(false);
      expect(playAskSuccess).not.toHaveBeenCalled();
      expect(playAskFail).not.toHaveBeenCalled();
    } finally {
      jest.mocked(getTableAudioContext).mockReturnValue(null);
      unmount();
      jest.useRealTimers();
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it.each([false, true])('unlocks Maya’s hand with her badge after a denial (rejoined: %s)', async rejoined => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    const roster = [makePlayer('maya', 'Maya', 2, 1), makePlayer('alice', 'Alice', 1, 0)];
    const init = makeGameInit('maya', roster);
    const held = { ...init.gameState, askHandoffFrom: 'alice' };
    act(() => {
      openWs();
      sendWsMessage({ ...init, gameState: rejoined ? held : { ...init.gameState, currentTurnPlayerId: 'alice' } });
      if (!rejoined) {
        sendWsMessage({ type: 'ask_result', askerId: 'alice', targetId: 'maya', cardId: '12_c',
          success: false, newTurnPlayerId: 'maya', lastMove: 'Alice asked Maya for Q♣ and was denied' });
        sendWsMessage({ type: 'game_state', state: held });
      }
    });
    const card = () => screen.getByTestId('card-wrapper-3_h');
    const badge = () => document.querySelector('[data-active-turn="true"]');
    expect(badge()).toHaveAttribute('data-player-id', 'alice');
    expect(screen.getByLabelText('Maya, you, being asked')).toHaveClass('asked-seat');
    expect(screen.queryByTestId('ask-declare-toggle')).toBeNull();
    fireEvent.click(card().firstElementChild!);
    expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    act(() => {
      sendWsMessage({ type: 'game_state', state: init.gameState });
      sendWsMessage({ type: 'turn_timer', playerId: 'maya', durationMs: 60000, expiresAt: Date.now() + 60000 });
    });
    expect(badge()).toHaveAttribute('data-player-id', 'maya');
    expect(document.querySelector('.asked-seat')).toBeNull();
    expect(screen.getByTestId('ask-declare-toggle')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
    expect(screen.getByTestId('inline-ask-tray')).toBeVisible();
  });

  it('clears a denial as soon as the next human ask reaches the player', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    const me = 'player-me';
    const roster = [makePlayer(me, 'Me', 1, 0), makePlayer('p2', 'Alice', 2, 1)];
    const init = makeGameInit(me, roster);
    act(() => {
      openWs();
      sendWsMessage({ ...init, type: 'game_init', hands: {},
        gameState: { ...init.gameState, botDelayMs: 6000 } });
    });
    await screen.findByTestId('game-view');
    const ask = (askerId: string, targetId: string, cardId: string, success: boolean) => act(() =>
      sendWsMessage({ type: 'ask_result', askerId, targetId, cardId, success,
        newTurnPlayerId: success ? askerId : targetId, lastMove: cardId }));
    jest.useFakeTimers();
    try {
      ask(me, 'p2', '5_h', false);
      await _advanceTime(20);
      expect(screen.getByLabelText('Requested cards')).toHaveTextContent('5');
      await _advanceTime(2400);
      expect(screen.getByTestId('ask-denied-card')).toHaveTextContent('5');
      ask('p2', me, '9_s', false);
      expect(screen.queryByTestId('ask-denied-card')).toBeNull();
      await _advanceTime(20);
      expect(screen.getByLabelText('Requested cards')).toHaveTextContent('9');
      await _advanceTime(2000);
      await _advanceTime(1);
      expect(screen.getByTestId('denied-speech-bubble-overlay')).toBeInTheDocument();
      ask(me, 'p2', '8_s', true);
      expect(screen.queryByTestId('denied-speech-bubble-overlay')).toBeNull();
      await _advanceTime(5020);
      expect(screen.getByTestId('card-flight-card')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['en', true], ['en', false],
    ['ja', false],
    ['fr', false],
    ['pt-BR', false],
  ] as const)('plays a five-card ask for a player in %s with final success %s', async (language, allGiven) => {
    await i18n.changeLanguage(language);
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    const me = 'player-me';
    const bot = 'p4';
    const roster = [
      makePlayer(me, 'Me', 1, 0), makePlayer(bot, 'Carol', 2, 1, { isBot: true }),
      makePlayer('p2', 'Alice', 1, 2), makePlayer('p5', 'Dave', 2, 3),
      makePlayer('p3', 'Bob', 1, 4), makePlayer('p6', 'Eve', 2, 5),
    ];
    const init = makeGameInit(me, roster);
    const state = { ...init.gameState, currentTurnPlayerId: bot };
    const batchCardIds = ['1_h', '2_h', '3_h', '4_h', '5_h'];
    const finalTurn = allGiven ? bot : me;
    act(() => {
      openWs();
      sendWsMessage({ ...init, type: 'game_init',
        myHand: [...batchCardIds.slice(0, allGiven ? 5 : 4), '9_s'], hands: {}, gameState: state });
    });
    await screen.findByTestId('game-view');
    jest.useFakeTimers();
    try {
      act(() => {
        for (const cardId of batchCardIds) {
          const success = allGiven || cardId !== '5_h';
          sendWsMessage({ type: 'ask_result', askerId: bot, targetId: me, cardId, batchCardIds,
            success, newTurnPlayerId: success ? bot : me, lastMove: cardId });
        }
        sendWsMessage({ type: 'hand_update', hand: ['9_s'] });
        sendWsMessage({ type: 'game_state', state: { ...state, currentTurnPlayerId: finalTurn, askHandoffFrom: bot } });
      });
      expect(screen.getByTestId('card-wrapper-9_s')).toBeInTheDocument();
      expect(screen.queryByTestId('card-wrapper-3_h')).toBeNull();
      const expectRank = (overlay: string, rank: string) =>
        expect(screen.getByTestId(overlay).querySelector('[data-rank]')).toHaveAttribute('data-rank', rank);
      await _advanceTime(20);
      const requestedCards = i18n.t('asks.AskedCardFan.requestedCards');
      const leaves = () => screen.getByLabelText(requestedCards).querySelectorAll('.asked-card-leaf');
      expect(leaves()).toHaveLength(5);
      const askedSeat = screen.getByLabelText(i18n.t('game.seat.status.beingAsked'), { exact: false });
      expect(askedSeat).toHaveAttribute('data-player-id', me);
      expect(document.querySelector('[data-active-turn]')).toHaveAttribute('data-player-id', bot);
      for (const [index, rank] of ['A', '2', '3', '4', '5'].entries()) {
        expect(askedSeat).toHaveClass('asked-seat');
        await _advanceTime(index === 0 ? 5000 : 450);
        if (allGiven || index < 4) {
          expectRank('card-flight-card', rank);
          expect(leaves()).toHaveLength(4 - index);
          await _advanceTime(2000);
        } else {
          expectRank('ask-denied-card', rank);
          expect(screen.getByLabelText(requestedCards)).toHaveTextContent(i18n.t('asks.AskedCardFan.no'));
          await _advanceTime(1800);
        }
        await _advanceTime(20);
      }
      expect(screen.queryByLabelText(requestedCards)).toBeNull();
      expect(screen.queryByTestId('card-flight-card')).toBeNull();
      expect(screen.queryByTestId('ask-denied-animation')).toBeNull();
      expect(document.querySelector('.asked-seat')).toBe(allGiven ? null : askedSeat);
      expect(document.querySelector('[data-active-turn]')).toHaveAttribute('data-player-id', bot);
      act(() => sendWsMessage({ type: 'game_state', state: { ...state, currentTurnPlayerId: finalTurn } }));
      expect(document.querySelector('.asked-seat')).toBeNull();
      expect(document.querySelector('[data-active-turn]')).toHaveAttribute('data-player-id', finalTurn);
      expect(playAskSuccess).toHaveBeenCalledTimes(allGiven ? 5 : 4);
      expect(playAskFail).toHaveBeenCalledTimes(allGiven ? 0 : 1);
    } finally {
      jest.useRealTimers();
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

describe('GamePage — game controls always available', () => {
  describe('6-player game — all human players', () => {
    const MY_PLAYER_ID = 'player-me';
    const players6 = [
      makePlayer(MY_PLAYER_ID, 'Me',    1, 0),
      makePlayer('p2',          'Alice', 1, 2),
      makePlayer('p3',          'Bob',   1, 4),
      makePlayer('p4',          'Carol', 2, 1),
      makePlayer('p5',          'Dave',  2, 3),
      makePlayer('p6',          'Eve',   2, 5),
    ];

    beforeEach(() => {
      mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    });

    it('shows Ask/Declare toggle when it is the player\'s turn', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

      // Connect WS and receive game_init
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
        expect(screen.getByTestId('toggle-declare')).toBeTruthy();
      });
    });

    it('does not show the turn indicator banner on a normal turn (seat highlight conveys this)', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-prompt')).toBeTruthy();
      });
      expect(screen.queryByTestId('turn-indicator')).toBeNull();
    });

    it('shows the ask-prompt hint when it is the player\'s turn with cards', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-prompt')).toBeTruthy();
      });
    });

    it('sends the player to Declare when no opponent has a card left to ask for', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      const myTeam = players6.find(player => player.playerId === MY_PLAYER_ID)!.teamId;
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID,
        players6.map(player => (player.teamId === myTeam ? player : { ...player, cardCount: 0 })))));

      await waitFor(() => expect(screen.getByTestId('ask-prompt')).toHaveTextContent('Choose Declare.'));
    });

    it('does not show an elimination chooser when the server sends a turn-recipient prompt', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      act(() => sendWsMessage({
        type: 'choose_turn_recipient_prompt',
        eliminatedPlayerId: MY_PLAYER_ID,
        eligibleTeammates: [
          { playerId: 'p2', displayName: 'Alice' },
          { playerId: 'p3', displayName: 'Bob' },
        ],
      }));

      expect(screen.queryByRole('heading', { name: /you've been eliminated/i })).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('disables the self seat during inline declare because self cards are auto-assigned', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('toggle-declare'));

      fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));

      const tray = await screen.findByTestId('inline-declare-tray');
      expect(within(tray).getByText(/1\/6 assigned/)).toBeTruthy();

      const mySeat = screen.getAllByTestId('declare-drop-seat')
        .find((seat) => seat.getAttribute('data-player-id') === MY_PLAYER_ID);
      expect(mySeat).toBeTruthy();
      expect(mySeat).toHaveAttribute('aria-disabled', 'true');
      expect(within(mySeat!).getByRole('img', { name: 'A♠ is fixed in your hand' })).toBeInTheDocument();
      expect(within(mySeat!).queryByTestId('declare-draggable-card')).toBeNull();
      expect(within(tray).getByRole('img', { name: 'A♠ is fixed in your hand' })).toBeInTheDocument();

      const cards = within(tray).getAllByTestId('declare-draggable-card');
      fireEvent.click(cards[0]);
      expect(within(tray).getByText(/1\/6 assigned/)).toBeTruthy();
      fireEvent.click(mySeat!);
      expect(tray).toBeInTheDocument();
      expect(within(tray).getByText(/1\/6 assigned/)).toBeTruthy();
    });

    it('keeps the declare tray open when assigning a card to a teammate seat', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      const send = jest.spyOn(lastMockWsInstance!, 'send');
      fireEvent.click(screen.getByTestId('toggle-declare'));

      fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));

      const tray = await screen.findByTestId('inline-declare-tray');
      const cards = within(tray).getAllByTestId('declare-draggable-card');
      fireEvent.click(cards[0]);

      const teammateSeat = screen.getAllByTestId('declare-drop-seat')
        .find((seat) => seat.getAttribute('data-player-id') === 'p2');
      expect(teammateSeat).toBeTruthy();
      fireEvent.click(teammateSeat!);

      expect(screen.getByTestId('inline-declare-tray')).toBeTruthy();
      expect(screen.getByText(/2\/6 assigned/)).toBeTruthy();
      const assigned = within(teammateSeat!).getByRole('button', { name: /Unassign 2♠/ });
      const slot = cards[0].parentElement;
      expect(slot).toHaveAttribute('data-owner', 'p2');
      fireEvent.click(cards[0]);
      const secondSeat = screen.getAllByTestId('declare-drop-seat').find(seat => seat.getAttribute('data-player-id') === 'p3')!;
      fireEvent.click(secondSeat);
      expect(slot).toHaveAttribute('data-owner', 'p3');
      expect(assigned).not.toBeInTheDocument();
      fireEvent.click(within(secondSeat).getByRole('button', { name: /Unassign 2♠/ }));
      expect(within(tray).getByRole('img', { name: '2 of Spades' })).toBeInTheDocument();
      expect(within(tray).getByText(/1\/6 assigned/)).toBeInTheDocument();
      expect(send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
        { type: 'declare_selecting', halfSuitId: 'low_s' },
      ]);
      for (const card of cards) {
        fireEvent.click(card);
        fireEvent.click(teammateSeat!);
      }
      fireEvent.click(within(tray).getByTestId('inline-declare-confirm'));
      expect(send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
        { type: 'declare_selecting', halfSuitId: 'low_s' },
        { type: 'declare_suit', halfSuitId: 'low_s', assignment: {
          '1_s': MY_PLAYER_ID, '2_s': 'p2', '3_s': 'p2', '4_s': 'p2', '5_s': 'p2', '6_s': 'p2',
        } },
      ]);
    });

    it('keeps hints usable and cancels the declaration on an outside tap', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      const send = jest.spyOn(lastMockWsInstance!, 'send');
      fireEvent.click(screen.getByTestId('toggle-declare'));

      expect(screen.queryByRole('button', { name: 'Hints' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));

      expect(await screen.findByTestId('inline-declare-tray')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Hints' }));
      expect(screen.getByRole('region', { name: 'Memory hints' })).toHaveTextContent('Low Spades');
      fireEvent.pointerDown(document.body);
      fireEvent.click(document.body);
      expect(screen.queryByRole('region', { name: 'Memory hints' })).toBeNull();

      await waitFor(() => {
        expect(screen.queryByTestId('inline-declare-tray')).toBeNull();
      });

      expect(send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
        { type: 'declare_selecting', halfSuitId: 'low_s' },
        { type: 'declare_selecting' },
      ]);
      const askBtn = screen.getByTestId('toggle-ask') as HTMLButtonElement;
      expect(askBtn.getAttribute('aria-checked')).toBe('true');
    });

    it('submits an ask when the player picks an inline ask card and taps an opponent seat', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      const sendSpy = jest.spyOn(lastMockWsInstance as MockWebSocket, 'send');
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
      expect(screen.getByTestId('ask-prompt')).toHaveTextContent(
        'Pick one or more missing cards from Low Hearts. Click anywhere outside to cancel.',
      );
      fireEvent.click(screen.getByTestId('inline-ask-card-1_h'));

      const carolSeat = document.querySelector('[data-player-id="p4"]') as HTMLElement;
      expect(carolSeat).toBeTruthy();
      fireEvent.click(carolSeat);

      expect(sendSpy).toHaveBeenCalledWith(
        JSON.stringify({ type: 'ask_card', targetPlayerId: 'p4', cardId: '1_h' }),
      );
    });

    it('dismisses the ask tray when the player clicks outside it', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      expect(screen.queryByRole('button', { name: 'Hints' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));

      expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();

      expect(screen.queryByTestId('ask-declare-toggle')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Hints' }));
      expect(screen.getByRole('region', { name: 'Memory hints' })).toHaveTextContent('Low Hearts');
      fireEvent.click(document.body);
      expect(screen.queryByRole('button', { name: 'Hints' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Memory hints' })).toBeNull();

      await waitFor(() => {
        expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
        expect(screen.getByTestId('ask-declare-toggle')).toBeVisible();
      });
    });

    it('continues a successful multi-card ask without legacy result text', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      const sendSpy = jest.spyOn(lastMockWsInstance as MockWebSocket, 'send');
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
      fireEvent.click(screen.getByTestId('inline-ask-card-1_h'));
      fireEvent.click(screen.getByTestId('inline-ask-card-2_h'));

      const carolSeat = document.querySelector('[data-player-id="p4"]') as HTMLElement;
      expect(carolSeat).toBeTruthy();
      fireEvent.click(carolSeat);

      expect(sendSpy).toHaveBeenCalledWith(
        JSON.stringify({
          type: 'ask_card',
          targetPlayerId: 'p4',
          cardId: '1_h',
          batchCardIds: ['1_h', '2_h'],
        }),
      );

      jest.useFakeTimers();
      try {
        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: MY_PLAYER_ID,
          targetId: 'p4',
          cardId: '1_h',
          success: true,
          newTurnPlayerId: MY_PLAYER_ID,
          lastMove: '',
        }));

        act(() => sendWsMessage({
          type: 'game_players',
          players: [
            makePlayer(MY_PLAYER_ID, 'Me', 1, 0),
            makePlayer('p2', 'Alice', 1, 2),
            makePlayer('p3', 'Bob', 1, 4),
            makePlayer('p4', 'Carol', 2, 1, { cardCount: 4 }),
            makePlayer('p5', 'Dave', 2, 3),
            makePlayer('p6', 'Eve', 2, 5),
          ],
        }));

        await waitFor(() => {
          expect(sendSpy).toHaveBeenCalledWith(
            JSON.stringify({
              type: 'ask_card',
              targetPlayerId: 'p4',
              cardId: '2_h',
              batchCardIds: ['1_h', '2_h'],
            }),
          );
        });

        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: MY_PLAYER_ID,
          targetId: 'p4',
          cardId: '2_h',
          success: true,
          newTurnPlayerId: MY_PLAYER_ID,
          lastMove: '',
        }));

        await _advanceTime(5020);
        await _advanceTime(2000);
        await _advanceTime(1450);
        await waitFor(() => {
          expect(screen.getByTestId('last-move-display').textContent).toContain(
            'Me asked Carol for A♥ and 2♥ — got them',
          );
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('shows the full multi-card request in the ask bubble during a queued ask batch', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
      fireEvent.click(screen.getByTestId('inline-ask-card-1_h'));
      fireEvent.click(screen.getByTestId('inline-ask-card-2_h'));

      const carolSeat = document.querySelector('[data-player-id="p4"]') as HTMLElement;
      expect(carolSeat).toBeTruthy();
      fireEvent.click(carolSeat);

      jest.useFakeTimers();
      try {
        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: MY_PLAYER_ID,
          targetId: 'p4',
          cardId: '1_h',
          success: true,
          newTurnPlayerId: MY_PLAYER_ID,
          lastMove: 'Me asked Carol for A♥ — got it',
        }));

        act(() => {
          jest.advanceTimersByTime(20);
        });

        expect(screen.getByTestId('ask-speech-bubble-text').textContent).toBe(
          'Carol, can I have the A♥ and 2♥?',
        );
        const table = screen.getByTestId('ask-speech-bubble-overlay').parentElement;
        expect(table).toHaveClass('game-table-space');
        expect(table).toContainElement(screen.getByLabelText('Requested cards'));
        expect(screen.queryByTestId('card-flight-animation')).toBeNull();

        act(() => { jest.advanceTimersByTime(1100); });
        act(() => sendWsMessage({
          type: 'ask_result', askerId: MY_PLAYER_ID, targetId: 'p4', cardId: '2_h',
          batchCardIds: ['1_h', '2_h'], success: true, newTurnPlayerId: MY_PLAYER_ID,
          lastMove: 'Me asked Carol for 2♥ — got it',
        }));
        act(() => { jest.advanceTimersByTime(20); });
        expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent('A♥ and 2♥');
        act(() => { jest.advanceTimersByTime(1300); });
        expect(screen.queryByTestId('ask-speech-bubble-overlay')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('shows only the card question when a bot ask includes its reasoning', async () => {
      const playersWithBot = [
        makePlayer(MY_PLAYER_ID, 'Me', 1, 0),
        makePlayer('p2', 'Alice', 1, 2),
        makePlayer('p3', 'Bob', 1, 4),
        makePlayer('p4', 'CarolBot', 2, 1, { isBot: true }),
        makePlayer('p5', 'Dave', 2, 3),
        makePlayer('p6', 'Eve', 2, 5),
      ];

      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, playersWithBot)));

      jest.useFakeTimers();
      try {
        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: 'p4',
          targetId: MY_PLAYER_ID,
          cardId: '1_h',
          botAskNarration: {
            reason: 'known_holder',
          },
          success: true,
          newTurnPlayerId: 'p4',
          lastMove: 'CarolBot asked Me for A♥ — got it',
        }));

        act(() => {
          jest.advanceTimersByTime(20);
        });

        const bubbleText = screen.getByTestId('ask-speech-bubble-text').textContent ?? '';
        expect(bubbleText).toBe('Me, may I take your A♥?');
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([false, true])('aggregates consecutive asks in the banner (progressive bot batch: %s)', async (botBatch) => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      const roster = players6.map(player => player.playerId === 'p4' ? { ...player, isBot: botBatch } : player);
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, roster)));

      jest.useFakeTimers();
      try {
        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: 'p4',
          targetId: 'player-me',
          cardId: '10_c',
          ...(botBatch && { animation: { checkMs: 2000, replyMs: 3000, motionMs: 2000 } }),
          success: true,
          newTurnPlayerId: 'p4',
          lastMove: 'Carol asked Me for 10♣ — got it',
        }));

        await _advanceTime(20);
        expect(screen.getByTestId('ask-speech-bubble-text')).toHaveTextContent('10♣');
        expect(screen.getByTestId('ask-speech-bubble-text')).not.toHaveTextContent('J♣');
        await _advanceTime(2000);
        await waitFor(() => {
          expect(screen.getByTestId('last-move-display').textContent).toContain(
            'Carol asked Me for 10♣ — got it',
          );
        });

        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: 'p4',
          targetId: 'player-me',
          cardId: '11_c',
          ...(botBatch && { batchCardIds: ['10_c', '11_c'], animation: { checkMs: 0, replyMs: 400, motionMs: 1750 } }),
          success: false,
          newTurnPlayerId: 'player-me',
          lastMove: 'Carol asked Me for J♣ — denied',
        }));

        await _advanceTime(5020);
        await _advanceTime(2000);
        await _advanceTime(1450);
        await waitFor(() => {
          expect(screen.getByTestId('last-move-display').textContent).toContain(
            'Carol asked Me for 10♣ and J♣ — got 10♣; denied J♣',
          );
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('shows the first answered card in the full request when its reply appears', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      jest.useFakeTimers();
      try {
        act(() => sendWsMessage({
          type: 'ask_result',
          askerId: 'p4',
          targetId: 'player-me',
          cardId: '10_c',
          batchCardIds: ['10_c', '11_c', '12_c'],
          success: true,
          newTurnPlayerId: 'p4',
          lastMove: 'Carol asked Me for 10♣ — got it',
        }));

        await _advanceTime(20);
        expect(screen.getByTestId('last-move-display').textContent).toBe('Carol asked Me for 10♣, J♣, and Q♣ - ?');
        expect(playAskSuccess).not.toHaveBeenCalled();
        await _advanceTime(2020);
        expect(playAskSuccess).toHaveBeenCalledTimes(1);
        await waitFor(() => {
          expect(screen.getByTestId('last-move-display').textContent).toContain(
            'Carol asked Me for 10♣, J♣, and Q♣ — got 10♣',
          );
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does NOT show Declare button when it is NOT the player\'s turn', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      // Send game_init where Carol (p4) is on turn, not me
      act(() => sendWsMessage({
        ...makeGameInit(MY_PLAYER_ID, players6),
        gameState: {
          status: 'active',
          currentTurnPlayerId: 'p4', // not my turn
          scores: { team1: 0, team2: 0 },
          lastMove: null,
          winner: null,
          tiebreakerWinner: null,
          declaredSuits: [],
        },
      }));

      await waitFor(() => {
        // game-controls div is shown (player is in the game)
        expect(screen.getByTestId('game-controls')).toBeTruthy();
      });
      // But Ask/Declare toggle must not appear (not my turn)
      expect(screen.queryByTestId('ask-declare-toggle')).toBeNull();
    });

    it('enables declarations for a seated player on their turn', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players6)));

      await waitFor(() => {
        // Toggle is shown and Declare side is enabled (not disabled)
        const declareBtn = screen.getByTestId('toggle-declare') as HTMLButtonElement;
        expect(declareBtn.disabled).toBe(false);
      });
    });
  });

  describe('6-player game — all-bot opponent team', () => {
    const MY_PLAYER_ID = 'player-me';
    const allBotOpponents = [
      makePlayer(MY_PLAYER_ID,  'Me',         1, 0),
      makePlayer('t1b',          'Alice',      1, 2),
      makePlayer('t1c',          'Bob',        1, 4),
      makePlayer('bot1',         'silly_penguin',   2, 1, { isBot: true }),
      makePlayer('bot2',         'clever_dolphin',  2, 3, { isBot: true }),
      makePlayer('bot3',         'curious_maxwell', 2, 5, { isBot: true }),
    ];

    beforeEach(() => {
      mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    });

    it('shows Ask/Declare toggle when opponents are all bots', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, allBotOpponents)));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });
    });

    it('shows the player\'s hand even when all opponents are bots', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, allBotOpponents)));

      await waitFor(() => {
        // Card hand area is shown (player has 5 cards from makeGameInit)
        expect(screen.getByTestId('game-controls')).toBeTruthy();
        expect(screen.getByTestId('card-hand')).toHaveAttribute('aria-label', expect.stringMatching(/^Your hand:/));
      });
    });
  });

  describe('8-player game — mixed human/bot opponents', () => {
    const MY_PLAYER_ID = 'player-me';
    const players8 = [
      makePlayer(MY_PLAYER_ID, 'Me',     1, 0),
      makePlayer('t1b',         'T1B',   1, 2),
      makePlayer('t1c',         'T1C',   1, 4),
      makePlayer('t1d',         'T1D',   1, 6),
      makePlayer('bot1',        'bot_a', 2, 1, { isBot: true }),
      makePlayer('p6',          'T2B',   2, 3),
      makePlayer('bot2',        'bot_b', 2, 5, { isBot: true }),
      makePlayer('p8',          'T2D',   2, 7),
    ];

    beforeEach(() => {
      mockGetRoomByCode.mockResolvedValue({
        room: buildRoom('in_progress', { player_count: 8 }),
      });
    });

    it('shows Ask/Declare toggle in an 8-player game on the player\'s turn', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());
      act(() => openWs());
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players8, { playerCount: 8 })));

      await waitFor(() => {
        expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy();
      });
    });

    it('shows game controls immediately after game_init', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

      // Before WS open: player-hand-area shows connecting status
      expect(screen.getByTestId('seat-status')).toBeTruthy();

      // After WS open but before game_init: still connecting
      act(() => openWs());
      // Still no game-controls yet (game_init not received)
      expect(screen.queryByTestId('game-controls')).toBeNull();

      // After game_init: controls immediately visible
      act(() => sendWsMessage(makeGameInit(MY_PLAYER_ID, players8, { playerCount: 8 })));

      await waitFor(() => {
        expect(screen.getByTestId('game-controls')).toBeTruthy();
      });
    });
  });

  describe('connecting before seat initialization', () => {
    beforeEach(() => {
      mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    });

    it('rejects a retired spectator link without opening the room', async () => {
      mockSpectatorToken = 'old-token';
      render(<GamePage params={makeParams('ABC123')} />);
      expect(await screen.findByText('This page could not be found')).toBeInTheDocument();
      expect(mockGetRoomByCode).not.toHaveBeenCalled();
    });

    it('shows "Connecting to game…" when WS is open but game_init not yet received', async () => {
      render(<GamePage params={makeParams('ABC123')} />);
      await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

      // Open the WS but do NOT send game_init
      act(() => openWs());

      await waitFor(() => {
        // Should show "Connecting to game…" not "Watching as spectator"
        expect(screen.getByTestId('seat-status').textContent).toContain('Connecting to game');
      });
      expect(screen.queryByText('Watching as spectator')).toBeNull();
    });

  });
});

// ---------------------------------------------------------------------------
// Declaration outcome broadcast
//
// Verifies that:
// 1. lastMove text is displayed after a declaration_result arrives
// 2. declaration_result.correct and.winningTeam are reflected in lastMove
// ---------------------------------------------------------------------------

describe('GamePage — declaration outcome broadcast', () => {
  const MY_PLAYER_ID = 'player-me';

  const players6 = [
    makePlayer(MY_PLAYER_ID, 'Me',    1, 0),
    makePlayer('p2',          'Alice', 1, 2),
    makePlayer('p3',          'Bob',   1, 4),
    makePlayer('p4',          'Carol', 2, 1),
    makePlayer('p5',          'Dave',  2, 3),
    makePlayer('p6',          'Eve',   2, 5),
  ];

  function makeGameState(overrides: Partial<{
    scores: { team1: number; team2: number };
    lastMove: string | null;
    currentTurnPlayerId: string;
  }> = {}) {
    return {
      status: 'active',
      currentTurnPlayerId: overrides.currentTurnPlayerId ?? MY_PLAYER_ID,
      scores: overrides.scores ?? { team1: 0, team2: 0 },
      lastMove: overrides.lastMove ?? null,
      winner: null,
      tiebreakerWinner: null,
      declaredSuits: [],
    };
  }

  beforeEach(() => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
  });

  it('shows only the declarer until the declaration is submitted or cancelled', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => {
      openWs();
      sendWsMessage({ ...makeGameInit(MY_PLAYER_ID, players6), gameState: makeGameState({ currentTurnPlayerId: 'p2' }) });
      sendWsMessage({ type: 'declaration_activity', declarerId: 'p2', active: true });
    });
    expect(screen.getByTestId('declaration-progress-banner')).toHaveTextContent(/^Alice is declaring$/);
    act(() => sendWsMessage({ type: 'declaration_activity', declarerId: 'p2', active: false }));
    expect(screen.queryByTestId('declaration-progress-banner')).toBeNull();
  });

  it('1. declaration_result triggers lastMove display (correct declaration)', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit(MY_PLAYER_ID, players6),
      gameState: makeGameState(),
    }));

    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    // Simulate receiving a declaration_result (correct declaration by Team 1)
    act(() => sendWsMessage({
      type: 'declaration_result',
      declarerId: MY_PLAYER_ID,
      halfSuitId: 'low_s',
      correct: true,
      winningTeam: 1,
      newTurnPlayerId: MY_PLAYER_ID,
      assignment: {
        '1_s': MY_PLAYER_ID, '2_s': MY_PLAYER_ID,
        '3_s': 'p2', '4_s': 'p2',
        '5_s': 'p3', '6_s': 'p3',
      },
      lastMove: 'Me declared Low ♠ — correct! Team 1 scores',
    }));

    // The lastMove message should appear in the UI
    await waitFor(() => {
      const lastMoveEl = screen.queryByTestId('last-move-display') ?? document.body;
      // The message text is rendered by LastMoveDisplay
      expect(lastMoveEl.textContent).toContain('Team 1 scores');
    });

    expect(screen.queryByTestId('declaration-result-overlay')).toBeNull();
  });

  it('2. declaration_result triggers lastMove display (incorrect declaration)', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit(MY_PLAYER_ID, players6),
      gameState: makeGameState(),
    }));

    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    // Simulate receiving a declaration_result (incorrect — opponent team scores)
    act(() => sendWsMessage({
      type: 'declaration_result',
      declarerId: MY_PLAYER_ID,
      halfSuitId: 'low_s',
      correct: false,
      winningTeam: 2,
      newTurnPlayerId: 'p4',
      assignment: {
        '1_s': MY_PLAYER_ID, '2_s': MY_PLAYER_ID,
        '3_s': 'p3', '4_s': 'p3',
        '5_s': 'p2', '6_s': 'p2',
      },
      lastMove: 'Me declared Low ♠ — incorrect! Team 2 scores',
    }));

    await waitFor(() => {
      const lastMoveEl = screen.queryByTestId('last-move-display') ?? document.body;
      expect(lastMoveEl.textContent).toContain('Team 2 scores');
    });

    expect(screen.queryByTestId('declaration-result-overlay')).toBeNull();
  });

  it.each([
    [true], [false],
  ] as const)('shows the final declaration to a player for seven seconds (correct=%s)', async (correct) => {
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => {
      openWs();
      const init = makeGameInit(MY_PLAYER_ID, players6);
      sendWsMessage(init);
    });

    const holders = { '1_c': MY_PLAYER_ID, '2_c': MY_PLAYER_ID, '3_c': 'p2', '4_c': 'p2', '5_c': 'p3', '6_c': 'p3' };
    const result = {
      declarerId: 'p2', halfSuitId: 'low_c', correct, winningTeam: correct ? 1 : 2,
      assignment: correct ? holders : { ...holders, '1_c': 'p2' },
      lastMove: `Alice declared Low Clubs — ${correct ? 'correct' : 'incorrect'}! Team ${correct ? 1 : 2} scores`,
    };
    const scores = correct ? { team1: 5, team2: 3 } : { team1: 3, team2: 5 };
    jest.useFakeTimers();
    try {
      act(() => {
        sendWsMessage({ type: 'declaration_result', ...result });
        if (!correct) {
          sendWsMessage({
            type: 'declarationFailed', ...result, actualHolders: holders,
            wrongAssignmentDiffs: [{ card: '1_c', claimedPlayerId: 'p2', actualPlayerId: MY_PLAYER_ID }],
          });
        }
        sendWsMessage({ type: 'game_state', state: {
          ...makeGameState(), status: 'completed', scores, winner: result.winningTeam, lastMove: result.lastMove,
        } });
      });
      const reveal = screen.getByRole('region', { name: 'Declared cards by actual holder' });
      expect(reveal).toHaveTextContent(correct ? '6 of 6 correct' : '5 of 6 correct');
      expect(within(reveal).getByRole('list')).toBeVisible();
      if (correct) {
        expect(within(reveal).queryByRole('table')).toBeNull();
      } else {
        const table = within(reveal).getByRole('table', { name: 'Missed cards' });
        expect(within(table).getByRole('columnheader', { name: 'Alice declared' })).toBeVisible();
        const cells = within(table).getAllByRole('cell');
        expect(cells.map(cell => cell.textContent)).toEqual(['Alice', 'You']);
      }
      expect(screen.queryByTestId('game-completed-view')).toBeNull();
      expect(screen.queryByTestId('ask-declare-toggle')).toBeNull();

      await _advanceTime(1000);
      act(() => sendWsMessage({ type: 'game_over', winner: result.winningTeam, scores }));
      await _advanceTime(5999);
      expect(reveal).toBeInTheDocument();
      expect(screen.queryByTestId('game-completed-view')).toBeNull();
      await _advanceTime(1);
      expect(reveal).not.toBeInTheDocument();
      expect(screen.getByTestId('game-completed-view')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears a failed declaration reveal after seven seconds', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit(MY_PLAYER_ID, players6),
      gameState: makeGameState(),
    }));

    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    jest.useFakeTimers();
    try {
      act(() => sendWsMessage({
        type: 'declarationFailed',
        declarerId: MY_PLAYER_ID,
        halfSuitId: 'low_c',
        winningTeam: 2,
        assignment: {
          '1_c': MY_PLAYER_ID,
          '2_c': 'p2',
          '3_c': 'p3',
          '4_c': 'p4',
          '5_c': 'p5',
          '6_c': 'p6',
        },
        wrongAssignmentDiffs: [
          { card: '1_c', claimedPlayerId: MY_PLAYER_ID, actualPlayerId: 'p4' },
          { card: '4_c', claimedPlayerId: 'p4', actualPlayerId: MY_PLAYER_ID },
        ],
        actualHolders: {
          '1_c': 'p4',
          '2_c': 'p2',
          '3_c': 'p3',
          '4_c': MY_PLAYER_ID,
          '5_c': 'p5',
          '6_c': 'p6',
        },
        lastMove: 'Me declared Low Clubs — incorrect! Team 2 scores',
      }));

      expect(screen.getByRole('region', { name: 'Declared cards by actual holder' })).toBeInTheDocument();

      act(() => {
        jest.advanceTimersByTime(7_000);
      });

      expect(screen.queryByRole('region', { name: 'Declared cards by actual holder' })).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('3. declare modal is closed after declaration_result is received', async () => {
    render(<GamePage params={makeParams('ABC123')} />);
    await waitFor(() => expect(screen.getByTestId('game-view')).toBeTruthy());

    act(() => openWs());
    act(() => sendWsMessage({
      ...makeGameInit(MY_PLAYER_ID, players6),
      gameState: makeGameState(),
    }));

    await waitFor(() => expect(screen.getByTestId('ask-declare-toggle')).toBeTruthy());

    // Enter declare mode via toggle
    act(() => {
      screen.getByTestId('toggle-declare').click();
    });

    // Send declaration_result — declare mode should reset
    act(() => sendWsMessage({
      type: 'declaration_result',
      declarerId: MY_PLAYER_ID,
      halfSuitId: 'low_s',
      correct: true,
      winningTeam: 1,
      newTurnPlayerId: MY_PLAYER_ID,
      assignment: {},
      lastMove: 'Me declared Low ♠ — correct! Team 1 scores',
    }));

    await waitFor(() => {
      // Declare mode should be reset (toggle back to Ask)
      const askBtn = screen.getByTestId('toggle-ask') as HTMLButtonElement;
      expect(askBtn.getAttribute('aria-checked')).toBe('true');
    });
  });
});

// ---------------------------------------------------------------------------
// Rematch vote UI — vote panel, rematch-starting overlay,
// and room-dissolved dissolution notice.
//
// Tests:
// 1. After game_over + rematch_vote_update, RematchVotePanel is shown
// 2. Clicking Yes sends rematch_vote message to server
// 3. Clicking No sends rematch_vote message to server
// 4. rematch_start shows "Rematch starting…" overlay and triggers redirect
// 5. room_dissolved (timeout) shows dissolution notice instead of vote panel
// 6. room_dissolved (majority_no) shows dissolution notice with correct text
// 7. rematch_declined alone shows RematchVotePanel in declined state
// 8. room_dissolved replaces the vote panel in the UI
// ---------------------------------------------------------------------------

describe('GamePage — rematch vote UI and room_dissolved', () => {
  const MY_PLAYER_ID = 'player-me';

  const players6 = [
    makePlayer(MY_PLAYER_ID, 'Me',    1, 0),
    makePlayer('p2',          'Alice', 1, 2),
    makePlayer('p3',          'Bob',   1, 4),
    makePlayer('p4',          'Carol', 2, 1),
    makePlayer('p5',          'Dave',  2, 3),
    makePlayer('p6',          'Eve',   2, 5),
  ];

  /** Minimal rematch_vote_update payload for a 6-player game */
  function makeVoteUpdate(overrides: Record<string, unknown> = {}) {
    return {
      type: 'rematch_vote_update',
      yesCount: 0,
      noCount: 0,
      totalCount: 6,
      humanCount: 6,
      majority: 4,
      majorityReached: false,
      majorityDeclined: false,
      votes: {},
      playerVotes: [
        { playerId: MY_PLAYER_ID, displayName: 'Me',    isBot: false, vote: null },
        { playerId: 'p2',          displayName: 'Alice', isBot: false, vote: null },
        { playerId: 'p3',          displayName: 'Bob',   isBot: false, vote: null },
        { playerId: 'p4',          displayName: 'Carol', isBot: false, vote: null },
        { playerId: 'p5',          displayName: 'Dave',  isBot: false, vote: null },
        { playerId: 'p6',          displayName: 'Eve',   isBot: false, vote: null },
      ],
      ...overrides,
    };
  }

  function makeGameOver() {
    return {
      type: 'game_over',
      winner: 1,
      tiebreakerWinner: null,
      scores: { team1: 5, team2: 3 },
    };
  }

  /**
   * game_init establishes myPlayerId so the players-only vote panel guard
   * passes (`myPlayerId && (rematchVote || rematchDeclined)`).
   */
  function makeCompletedGameInit() {
    return {
      type: 'game_init',
      myPlayerId: MY_PLAYER_ID,
      myHand: [],
      players: players6.map((p) => ({ ...p, cardCount: 0, isCurrentTurn: false })),
      gameState: {
        status: 'completed',
        currentTurnPlayerId: null,
        scores: { team1: 5, team2: 3 },
        lastMove: null,
        winner: 1,
        tiebreakerWinner: null,
        declaredSuits: [],
      },
      variant: 'remove_7s',
      playerCount: 6,
    };
  }

  /** Advance to game-over state with WS messages already sent. */
  async function setupCompletedGame() {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });
    render(<GamePage params={makeParams('ABC123')} />);

    await waitFor(() => {
      expect(screen.getByTestId('game-completed-view')).toBeTruthy();
    });

    act(() => openWs());
    // Establish myPlayerId so the player-only vote guard passes
    act(() => sendWsMessage(makeCompletedGameInit()));
    act(() => sendWsMessage(makeGameOver()));
    act(() => sendWsMessage(makeVoteUpdate()));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    lastMockWsInstance = null;
  });

  it('1. shows RematchVotePanel above the rewards after game_over + rematch_vote_update', async () => {
    await setupCompletedGame();

    const vote = await screen.findByTestId('rematch-vote-panel');
    expect(vote.compareDocumentPosition(screen.getByTestId('reward-results'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('shows the duration and lets only the host start an approved rematch', async () => {
    await setupCompletedGame();
    const init = makeCompletedGameInit();
    act(() => sendWsMessage({ ...init, gameState: { ...init.gameState, matchDurationMs: 612000 } }));
    expect(screen.getByText('Match duration')).toBeVisible();
    expect(screen.getByText('10m 12s')).toHaveAttribute('datetime', 'PT612S');
    const start = () => screen.queryByRole('button', { name: 'Start Rematch' });
    expect(start()).toBeNull();
    const approved = { roundId: 'round', yesCount: 4, majorityReached: true };
    act(() => sendWsMessage(makeVoteUpdate({ ...approved, hostPlayerId: 'p2' })));
    expect(screen.getByText('Waiting for the host to start.')).toBeVisible();
    expect(start()).toBeNull();
    act(() => sendWsMessage(makeVoteUpdate({ ...approved, hostPlayerId: MY_PLAYER_ID })));
    fireEvent.click(start()!);
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'rematch_initiate', roundId: 'round' }));
    expect(screen.getByTestId('game-completed-view')).toBeVisible();
  });

  it('2. Yes button sends rematch_vote with vote: true', async () => {
    const sentMessages: unknown[] = [];
    await setupCompletedGame();

    if (lastMockWsInstance) {
      lastMockWsInstance.send = (data: string) => sentMessages.push(JSON.parse(data));
    }

    await waitFor(() => expect(screen.getByTestId('rematch-yes-btn')).toBeTruthy());
    act(() => { screen.getByTestId('rematch-yes-btn').click(); });

    expect(sentMessages).toContainEqual({ type: 'rematch_vote', vote: true });
  });

  it('3. No button sends rematch_vote with vote: false', async () => {
    const sentMessages: unknown[] = [];
    await setupCompletedGame();

    if (lastMockWsInstance) {
      lastMockWsInstance.send = (data: string) => sentMessages.push(JSON.parse(data));
    }

    await waitFor(() => expect(screen.getByTestId('rematch-no-btn')).toBeTruthy());
    act(() => { screen.getByTestId('rematch-no-btn').click(); });

    expect(sentMessages).toContainEqual({ type: 'rematch_vote', vote: false });
  });

  const _init = (status: string) => {
    const init = makeCompletedGameInit();
    return { ...init, gameState: { ...init.gameState, status } };
  };

  async function _reconnect(...frames: object[]) {
    jest.useFakeTimers();
    try {
      act(() => { lastMockWsInstance!.readyState = 3; lastMockWsInstance!.onclose?.({ code: 1006, reason: '' } as CloseEvent); });
      await _advanceTime(5_000);
    } finally { jest.useRealTimers(); }
    // The first frames can come so close together that the page draws only the last one.
    act(() => {
      openWs();
      for (const frame of frames.length ? frames : [makeCompletedGameInit(), makeVoteUpdate()]) sendWsMessage(frame);
    });
  }

  const _later = () => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    return { promise: new Promise<void>((done, fail) => { resolve = done; reject = fail; }), resolve: () => resolve(), reject: () => reject(new Error('offline')) };
  };

  it.each(['someone wants a rematch', 'they vote'])('leaves a guest alone who comes back to a running game, and checks them after it once %s', async when => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    act(() => { openWs(); sendWsMessage(_init('active')); });
    await _reconnect(_init('active'));
    await act(async () => {});
    expect(screen.getByTestId('game-view')).toBeVisible();
    expect(mockSendAsGuest).not.toHaveBeenCalled();
    act(() => sendWsMessage(makeGameOver()));
    act(() => sendWsMessage(makeVoteUpdate()));
    expect(mockSendAsGuest).not.toHaveBeenCalled();
    const check = _later();
    mockSendAsGuest.mockReturnValueOnce(check.promise);
    // Also a guest who never votes keeps the seat in a rematch.
    if (when === 'someone wants a rematch') act(() => sendWsMessage(makeVoteUpdate({ yesCount: 1, votes: { p2: true } })));
    else fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
    const vote = JSON.stringify({ type: 'rematch_vote', vote: true });
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(lastMockWsInstance!.send).not.toHaveBeenCalledWith(vote);
    await act(async () => check.resolve());
    expect(lastMockWsInstance!.send.mock.calls.filter(([message]: [string]) => message === vote)).toHaveLength(1);
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
  });

  it('checks a guest at once who comes back to the results, but not one who comes back to the next game', async () => {
    await setupCompletedGame();
    mockSendAsGuest.mockRejectedValueOnce(new Error('offline'));
    await _reconnect();
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
    await act(async () => {});
    await _reconnect(_init('active'));
    await act(async () => {});
    expect(screen.getByTestId('game-view')).toBeVisible();
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
  });

  it('checks a guest again before a vote when the check after the reconnect failed', async () => {
    const vote = JSON.stringify({ type: 'rematch_vote', vote: true });
    await setupCompletedGame();
    mockSendAsGuest.mockRejectedValueOnce(new Error('offline'));
    await _reconnect();
    await act(async () => {});
    const second = _later();
    mockSendAsGuest.mockReturnValueOnce(second.promise);
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(mockSendAsGuest).toHaveBeenCalledTimes(2);
    expect(lastMockWsInstance!.send).not.toHaveBeenCalledWith(vote);
    await act(async () => second.resolve());
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(vote);
  });

  it('checks a guest again with each new Yes until a check succeeds', async () => {
    await setupCompletedGame();
    mockSendAsGuest.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await _reconnect();
    await act(async () => {});
    for (const [yesCount, checks] of [[1, 2], [2, 3], [3, 3]]) {
      await act(async () => { sendWsMessage(makeVoteUpdate({ yesCount })); });
      expect(mockSendAsGuest).toHaveBeenCalledTimes(checks);
    }
  });

  it('checks no more once a guest’s check has succeeded', async () => {
    await setupCompletedGame();
    await _reconnect();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'rematch_vote', vote: true }));
  });

  it('asks again when the connection drops while a vote waits, and sends only the new answer', async () => {
    await setupCompletedGame();
    const first = _later();
    mockSendAsGuest.mockReturnValueOnce(first.promise);
    await _reconnect();
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(screen.getByTestId('rematch-no-btn')).toBeDisabled();
    const second = _later();
    mockSendAsGuest.mockReturnValueOnce(second.promise);
    await _reconnect();
    expect(mockSendAsGuest).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('rematch-no-btn')).toBeEnabled();
    fireEvent.click(screen.getByTestId('rematch-no-btn'));
    // The check from the lost connection says nothing about this one.
    await act(async () => first.resolve());
    expect(lastMockWsInstance!.send).not.toHaveBeenCalledWith(expect.stringContaining('rematch_vote'));
    await act(async () => second.resolve());
    const votes = lastMockWsInstance!.send.mock.calls.filter(([message]: [string]) => message.includes('rematch_vote'));
    expect(votes).toEqual([[JSON.stringify({ type: 'rematch_vote', vote: false })]]);
  });

  it('closes the Players list when the next game starts', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    await setupCompletedGame();
    fireEvent.click(screen.getByRole('button', { name: 'Players' }));
    expect(screen.getByRole('dialog', { name: 'Players' })).toBeVisible();
    act(() => sendWsMessage({ type: 'rematch_starting', roomCode: 'ABC123' }));
    const init = makeCompletedGameInit();
    act(() => sendWsMessage({ ...init, gameState: { ...init.gameState, status: 'active' } }));
    expect(await screen.findByTestId('game-view')).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Players' })).toBeNull();
  });

  it('says that a player left only after their time to come back', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
    render(<GamePage params={makeParams('ABC123')} />);
    await screen.findByTestId('game-view');
    const init = makeCompletedGameInit();
    act(() => {
      openWs();
      sendWsMessage({ ...init, gameState: { ...init.gameState, status: 'active' },
        players: init.players.map(player => ({ ...player, isBot: player.playerId === 'p2' })) });
      sendWsMessage({ type: 'player_disconnected', playerId: 'p2', reconnectWindowMs: 60_000, expiresAt: Date.now() + 60_000 });
    });
    fireEvent.click(screen.getByTestId('game-menu-toggle'));
    fireEvent.click(screen.getByRole('button', { name: 'Players' }));
    const alice = within(screen.getByRole('dialog', { name: 'Players' })).getByRole('listitem', { name: 'Alice' });
    expect(alice).not.toHaveTextContent('Left');
    act(() => sendWsMessage({ type: 'reconnect_expired', playerId: 'p2' }));
    expect(alice).toHaveTextContent('Left');
  });

  it.each(['resolves', 'rejects'])('registers a guest again after a reconnect, and votes only when that %s', async outcome => {
    await setupCompletedGame();
    // The page checked the token itself when it loaded.
    expect(mockSendAsGuest).not.toHaveBeenCalled();
    let settle!: () => void;
    mockSendAsGuest.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      settle = outcome === 'resolves' ? resolve : () => reject(new Error('offline'));
    }));
    await _reconnect();
    expect(mockSendAsGuest).toHaveBeenCalledTimes(1);
    expect(mockSendAsGuest).toHaveBeenCalledWith({ displayName: 'TestPlayer', recoveryKey: 'guest-123' }, expect.any(Function));

    const vote = JSON.stringify({ type: 'rematch_vote', vote: true });
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(lastMockWsInstance!.send).not.toHaveBeenCalledWith(vote);
    await act(async () => settle());
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(vote);
  });

  it('holds the start of a rematch back in the same way', async () => {
    await setupCompletedGame();
    let settle!: () => void;
    mockSendAsGuest.mockReturnValueOnce(new Promise<void>(resolve => { settle = resolve; }));
    await _reconnect();
    act(() => sendWsMessage(makeVoteUpdate({ roundId: 'round', yesCount: 4, majorityReached: true, hostPlayerId: MY_PLAYER_ID })));
    fireEvent.click(screen.getByRole('button', { name: 'Start Rematch' }));
    const start = JSON.stringify({ type: 'rematch_initiate', roundId: 'round' });
    expect(lastMockWsInstance!.send).not.toHaveBeenCalledWith(start);
    await act(async () => settle());
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(start);
  });

  it('leaves an account’s token alone', async () => {
    mockReconnect = {
      status: 'ready', sessionId: MY_PLAYER_ID, bearerToken: 'account', isGuest: false,
      displayName: 'Me', errorMessage: null, refusal: null, retry: jest.fn(),
    };
    await setupCompletedGame();
    await _reconnect();
    expect(mockSendAsGuest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('rematch-yes-btn'));
    expect(lastMockWsInstance!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'rematch_vote', vote: true }));
  });

  it('opens the Players list from the results, with people who left and the blocked ones', async () => {
    const safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, blocked: new Set(['p3']) });
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    try {
      await setupCompletedGame();
      const init = makeCompletedGameInit();
      act(() => sendWsMessage({ ...init, players: init.players.map(player => ({
        ...player, isBot: player.playerId === 'p2',
        displayName: player.playerId === 'p3' ? 'Quiet Otter 41' : player.displayName,
      })) }));
      expect(screen.getByTestId('rematch-player-vote-p3')).toHaveTextContent('Quiet Otter 41');
      fireEvent.click(screen.getByRole('button', { name: 'Players' }));
      const list = screen.getByRole('dialog', { name: 'Players' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(5);
      expect(within(list).getByRole('listitem', { name: 'Alice' })).toHaveTextContent('Left');
      expect(within(list).getByRole('listitem', { name: 'Quiet Otter 41' })).toHaveTextContent('Blocked');
      expect(within(list).queryByText('Bob')).toBeNull();
      fireEvent.click(within(list).getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog', { name: 'Players' })).toBeNull();
    } finally { safety.mockRestore(); }
  });

  it('4. rematch_start shows "Rematch starting…" overlay and redirects', async () => {
    await setupCompletedGame();

    act(() => sendWsMessage({ type: 'rematch_start', roomCode: 'ABC123' }));

    await waitFor(() => {
      expect(screen.getByTestId('rematch-starting-view')).toBeTruthy();
    });
    expect(screen.getByText(/Rematch starting/i)).toBeTruthy();

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/room/ABC123');
    });
  });

  it('5. room_dissolved (timeout) shows dissolution notice', async () => {
    await setupCompletedGame();

    act(() => sendWsMessage({ type: 'rematch_declined', reason: 'timeout' }));
    act(() => sendWsMessage({ type: 'room_dissolved',   reason: 'timeout' }));

    await waitFor(() => {
      expect(screen.getByTestId('room-dissolved-notice')).toBeTruthy();
    });
    expect(screen.getByText(/Room dissolved/i)).toBeTruthy();
    expect(screen.getByText(/timed out/i)).toBeTruthy();
  });

  it('6. room_dissolved (majority_no) shows dissolution notice with correct text', async () => {
    await setupCompletedGame();

    act(() => sendWsMessage({ type: 'rematch_declined', reason: 'majority_no' }));
    act(() => sendWsMessage({ type: 'room_dissolved',   reason: 'majority_no' }));

    await waitFor(() => {
      expect(screen.getByTestId('room-dissolved-notice')).toBeTruthy();
    });
    expect(screen.getByText(/majority voted no/i)).toBeTruthy();
  });

  it('7. rematch_declined alone shows RematchVotePanel in declined state', async () => {
    await setupCompletedGame();

    act(() => sendWsMessage({ type: 'rematch_declined', reason: 'majority_no' }));

    await waitFor(() => {
      expect(screen.getByTestId('rematch-declined-panel')).toBeTruthy();
    });
    // Vote buttons gone after decline
    expect(screen.queryByTestId('rematch-vote-buttons')).toBeNull();
  });

  it('8. room_dissolved replaces the vote panel', async () => {
    await setupCompletedGame();

    // Vote panel is shown first
    await waitFor(() => expect(screen.getByTestId('rematch-vote-panel')).toBeTruthy());

    // Dissolution arrives
    act(() => sendWsMessage({ type: 'rematch_declined', reason: 'timeout' }));
    act(() => sendWsMessage({ type: 'room_dissolved',   reason: 'timeout' }));

    await waitFor(() => {
      expect(screen.getByTestId('room-dissolved-notice')).toBeTruthy();
    });
    // Vote panel and decline panel must no longer be shown
    expect(screen.queryByTestId('rematch-vote-panel')).toBeNull();
    expect(screen.queryByTestId('rematch-declined-panel')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// While the game socket reconnects (fake hook)
// ---------------------------------------------------------------------------

describe('GamePage — while the game socket reconnects', () => {
  const MY_PLAYER_ID = 'player-me';
  const HAND: CardId[] = ['1_s', '3_h', '5_d', '6_c', '9_s'];
  const players6: GamePlayer[] = [
    makePlayer(MY_PLAYER_ID, 'Me',    1, 0),
    makePlayer('p2',          'Alice', 1, 2),
    makePlayer('p3',          'Bob',   1, 4),
    makePlayer('p4',          'Carol', 2, 1),
    makePlayer('p5',          'Dave',  2, 3),
    makePlayer('p6',          'Eve',   2, 5),
  ];
  const GAME_OVER = {
    type: 'game_over' as const,
    winner: 1 as const,
    tiebreakerWinner: null,
    scores: { team1: 5, team2: 3 },
  };

  interface FakeSocket {
    state: UseGameSocketReturn;
    options: GameSocketOptions | null;
  }

  function activeState(currentTurnPlayerId: string | null, overrides: Partial<PublicGameState> = {}): PublicGameState {
    return {
      status: 'active',
      currentTurnPlayerId,
      scores: { team1: 0, team2: 0 },
      lastMove: null,
      winner: null,
      tiebreakerWinner: null,
      declaredSuits: [],
      ...overrides,
    };
  }

  function fakeGameSocket(overrides: Partial<UseGameSocketReturn> = {}): FakeSocket {
    const fake: FakeSocket = {
      options: null,
      state: {
        wsStatus: 'connected',
        stopCode: null,
        myPlayerId: MY_PLAYER_ID,
        myHand: HAND,
        askHistory: [],
        players: players6,
        gameState: activeState(MY_PLAYER_ID),
        variant: 'remove_7s',
        playerCount: 6,
        lastAskResult: null,
        nextAskAnimation: null,
        lastVisibleAskResult: null,
        finishAskAnimation: jest.fn(),
        lastDeclareResult: null,
        declarationReveal: null,
        turnTimer: null,
        declarationTimer: null,
        rematchVote: null,
        rematchDeclined: null,
        roomDissolved: null,
        botTakeover: null,
        reclaimQueued: false,
        reconnectWindows: {},
        declareProgress: null,
        eligibleNextTurnPlayerIds: [],
        postDeclarationHighlight: null,
        postDeclarationTimer: null,
        pendingTurnPassAck: false,
        error: null,
        sendAsk: jest.fn(),
        sendDeclare: jest.fn(),
        sendRematchVote: jest.fn(),
        sendRematchInitiate: jest.fn(),
        sendPartialSelection: jest.fn(),
        sendDeclareSelecting: jest.fn(),
        sendClearSelection: jest.fn(),
        sendGameAdvance: jest.fn(),
        sendBotSpeed: jest.fn(),
        sendChooseNextTurn: jest.fn(),
        retryNow: jest.fn(),
        ...overrides,
      },
    };
    mockGameSocket = (options) => {
      fake.options = options;
      return fake.state;
    };
    return fake;
  }

  /** Renders the page over the fake hook. The returned function applies one hook update in one render. */
  async function renderWithFake(fake: FakeSocket, readyTestId: string) {
    const params = makeParams('ABC123');
    const { rerender } = render(<GamePage params={params} />);
    await waitFor(() => expect(screen.getByTestId(readyTestId)).toBeTruthy());
    return (patch: Partial<UseGameSocketReturn>) => {
      fake.state = { ...fake.state, ...patch };
      rerender(<GamePage params={params} />);
    };
  }


  function clickSeat(playerId: string) {
    fireEvent.click(document.querySelector(`[data-player-id="${playerId}"]`) as HTMLElement);
  }

  function openAskTray(cardIds: CardId[]) {
    fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
    for (const cardId of cardIds) fireEvent.click(screen.getByTestId(`inline-ask-card-${cardId}`));
  }

  function openDeclareTray() {
    fireEvent.click(screen.getByTestId('toggle-declare'));
    fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));
    return screen.getByTestId('inline-declare-tray');
  }

  function teammateDropSeat(playerId: string) {
    return screen.getAllByTestId('declare-drop-seat').find((s) => s.getAttribute('data-player-id') === playerId)!;
  }

  function pressBar() {
    const text = within(screen.getByTestId('ws-reconnecting-banner')).getByText('Reconnecting…');
    fireEvent.mouseDown(text);
    fireEvent.click(text);
  }

  beforeEach(() => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('in_progress') });
  });

  it('shows the reconnect bar and keeps the hand on screen', async () => {
    const fake = fakeGameSocket({ wsStatus: 'reconnecting' });
    await renderWithFake(fake, 'game-view');

    expect(screen.getByTestId('ws-reconnecting-banner')).toBeTruthy();
    expect(document.querySelector('[data-testid="card-wrapper-1_s"]')).toBeTruthy();
  });

  it('does not send an ask when the opponent seat is clicked after the drop', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    openAskTray(['1_h']);

    update({ wsStatus: 'reconnecting' });
    clickSeat('p4');

    expect(fake.state.sendAsk).not.toHaveBeenCalled();
  });

  it('disables the confirm button of a completed declare tray after the drop', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    const tray = openDeclareTray();
    for (const card of within(tray).getAllByTestId('declare-draggable-card')) {
      fireEvent.click(card);
      fireEvent.click(
        screen.getAllByTestId('declare-drop-seat').find((s) => s.getAttribute('data-player-id') === 'p2')!,
      );
    }
    expect(screen.getByTestId('inline-declare-confirm')).toBeEnabled();

    update({ wsStatus: 'reconnecting' });
    const confirm = screen.getByTestId('inline-declare-confirm');
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);

    expect(fake.state.sendDeclare).not.toHaveBeenCalled();
  });

  it('drops a pending ask batch on a drop and frees the controls after the reconnect', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    openAskTray(['1_h', '2_h']);
    clickSeat('p4');
    expect(fake.state.sendAsk).toHaveBeenCalledWith('p4', '1_h', ['1_h', '2_h']);

    // Card 1 lands, so the page waits for Carol's count to drop before it asks for card 2.
    update({
      myHand: [...HAND, '1_h'],
      lastAskResult: {
        type: 'ask_result',
        askerId: MY_PLAYER_ID,
        targetId: 'p4',
        cardId: '1_h',
        success: true,
        newTurnPlayerId: MY_PLAYER_ID,
        lastMove: 'Me asked Carol for A♥ and got it',
      },
    });
    expect(screen.getByTestId('toggle-ask')).toBeDisabled();

    update({ wsStatus: 'reconnecting' });
    update({
      wsStatus: 'connected',
      lastAskResult: null,
      players: players6.map((p) => (p.playerId === 'p4' ? { ...p, cardCount: 4 } : p)),
      gameState: activeState(MY_PLAYER_ID),
    });

    expect(fake.state.sendAsk).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('toggle-ask')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Low Diamonds' }));
    expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();
  });

  it('frees the controls after an ask result identical to the last one before the drop', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    const gotAceOfHearts = () => ({
      type: 'ask_result' as const,
      askerId: MY_PLAYER_ID,
      targetId: 'p4',
      cardId: '1_h' as CardId,
      success: true,
      newTurnPlayerId: MY_PLAYER_ID,
      lastMove: 'Me asked Carol for A♥ — got it',
    });
    openAskTray(['1_h']);
    clickSeat('p4');
    update({ myHand: [...HAND, '1_h'], lastAskResult: gotAceOfHearts() });
    expect(screen.getByTestId('toggle-ask')).toBeEnabled();

    // Carol took the card back while the player was away, so asking for it again is the natural move.
    update({ wsStatus: 'reconnecting' });
    update({ wsStatus: 'connected', lastAskResult: null, myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });
    openAskTray(['1_h']);
    clickSeat('p4');
    expect(fake.state.sendAsk).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('toggle-ask')).toBeDisabled();

    update({ myHand: [...HAND, '1_h'], lastAskResult: gotAceOfHearts() });

    expect(screen.getByTestId('toggle-ask')).toBeEnabled();
  });

  it('keeps opponent seats reachable while the ask tray is open', async () => {
    const fake = fakeGameSocket();
    await renderWithFake(fake, 'game-view');
    openAskTray(['1_h']);

    expect(document.querySelector('[aria-modal]')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    const tray = screen.getByRole('region', { name: 'Ask for a card' });
    expect(tray).toHaveAccessibleDescription('After picking cards, use Tab to reach an opponent’s seat and press Enter to ask them.');

    const seat = screen.getByRole('button', { name: /Carol/ });
    seat.focus();
    fireEvent.keyDown(seat, { key: 'Enter' });
    expect(fake.state.sendAsk).toHaveBeenCalledWith('p4', '1_h', ['1_h']);
  });

  it('keeps an open ask tray when the reconnect bar is pressed', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    openAskTray(['1_h']);

    update({ wsStatus: 'reconnecting' });
    pressBar();

    expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();
    expect(screen.getByTestId('inline-ask-card-1_h')).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps an open declare tray when the reconnect bar is pressed', async () => {
    const fake = fakeGameSocket();
    const update = await renderWithFake(fake, 'game-view');
    openDeclareTray();

    update({ wsStatus: 'reconnecting' });
    pressBar();

    expect(screen.getByTestId('inline-declare-tray')).toBeTruthy();
  });

  describe('trays after the reconnect', () => {
    async function dropWithAskTrayOpen() {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);
      update({ wsStatus: 'reconnecting' });
      return update;
    }

    it('keeps the tray and its selection on the same turn with the same hand and declared suits', async () => {
      const update = await dropWithAskTrayOpen();

      update({ wsStatus: 'connected', myHand: [...HAND].reverse(), gameState: activeState(MY_PLAYER_ID) });

      expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();
      expect(screen.getByTestId('inline-ask-card-1_h')).toHaveAttribute('aria-pressed', 'true');
    });

    it('resets the tray when the hand changed', async () => {
      const update = await dropWithAskTrayOpen();

      update({ wsStatus: 'connected', myHand: [...HAND, '2_h'], gameState: activeState(MY_PLAYER_ID) });

      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });

    it('resets the tray when the declared suits changed', async () => {
      const update = await dropWithAskTrayOpen();

      update({
        wsStatus: 'connected',
        myHand: [...HAND],
        gameState: activeState(MY_PLAYER_ID, {
          declaredSuits: [{ halfSuitId: 'high_c', teamId: 2, declaredBy: 'p4' }],
        }),
      });

      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });

    it('resets the tray when it is no longer the player\'s turn', async () => {
      const update = await dropWithAskTrayOpen();

      update({ wsStatus: 'connected', myHand: [...HAND], gameState: activeState('p4') });
      // The tray hides on another player's turn anyway; it must stay closed when the turn comes back.
      update({ gameState: activeState(MY_PLAYER_ID) });

      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });
  });

  describe('the turn deadline during a drop', () => {
    const turnTimerIn = (ms: number) => ({
      type: 'turn_timer' as const,
      playerId: MY_PLAYER_ID,
      durationMs: 60_000,
      expiresAt: Date.now() + ms,
    });

    async function dropPastTheDeadlineWithAskTrayOpen() {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);
      // The reset runs on a timer, so fake timers must be in place before it arms.
      jest.useFakeTimers();
      update({ turnTimer: turnTimerIn(1000) });
      update({ wsStatus: 'reconnecting' });
      act(() => jest.advanceTimersByTime(1000));
      return update;
    }

    afterEach(() => {
      cleanup();
      jest.useRealTimers();
    });

    it('keeps assignments past the replaced turn clock and sends nothing at the declaration deadline', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      const tray = openDeclareTray();
      jest.useFakeTimers();
      update({ turnTimer: turnTimerIn(1000) });
      update({ declarationTimer: { type: 'declaration_timer', playerId: MY_PLAYER_ID, durationMs: 120_000, expiresAt: Date.now() + 2000 } });
      fireEvent.click(within(tray).getByRole('button', { name: /2♠/ }));
      fireEvent.click(teammateDropSeat('p3'));
      act(() => jest.advanceTimersByTime(1100));
      expect(tray).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(1000));
      // The server runs the one timeout outcome; the page never declares without Confirm.
      expect(fake.state.sendDeclare).not.toHaveBeenCalled();
      expect(screen.queryByTestId('inline-declare-tray')).toBeNull();
    });

    it('shows the live server deadline before and after a suit is picked, after cancel and reopen, and after a reconnect', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      jest.useFakeTimers();
      const seconds = (testId: string) => {
        act(() => jest.advanceTimersByTime(20));
        return screen.getByTestId(testId).textContent;
      };
      update({ turnTimer: turnTimerIn(5000) });

      fireEvent.click(screen.getByTestId('toggle-declare'));
      expect(seconds('countdown-timer-seconds')).toMatch(/^5\D/);

      fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));
      expect(seconds('declaration-timer-seconds')).toMatch(/^5\D/);

      const declarationTimer = {
        type: 'declaration_timer' as const, playerId: MY_PLAYER_ID, durationMs: 120_000, expiresAt: Date.now() + 120_000,
      };
      update({ declarationTimer });
      expect(seconds('declaration-timer-seconds')).toMatch(/^120\D/);

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('inline-declare-tray')).toBeNull();
      expect(seconds('countdown-timer-seconds')).toMatch(/^120\D/);

      act(() => jest.advanceTimersByTime(6000));
      openDeclareTray();
      expect(seconds('declaration-timer-seconds')).toMatch(/^114\D/);

      update({ wsStatus: 'reconnecting' });
      update({ wsStatus: 'connected', turnTimer: null, declarationTimer: null, myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });
      update({ declarationTimer });
      expect(screen.getByTestId('inline-declare-tray')).toBeInTheDocument();
      expect(seconds('declaration-timer-seconds')).toMatch(/^114\D/);
    });

    it('keeps the ask tray open when the old deadline passes during the drop', async () => {
      await dropPastTheDeadlineWithAskTrayOpen();

      expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();
      expect(screen.getByTestId('inline-ask-card-1_h')).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps the ask tray after a reconnect with a fresh deadline, and resets it when that deadline passes', async () => {
      const update = await dropPastTheDeadlineWithAskTrayOpen();
      update({ wsStatus: 'connected', turnTimer: null, myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });
      update({ turnTimer: turnTimerIn(60_000) });

      act(() => jest.advanceTimersByTime(59_999));
      expect(screen.getByTestId('inline-ask-tray')).toBeTruthy();
      act(() => jest.advanceTimersByTime(1));
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });
  });

  describe('tray edits during the drop', () => {
    it('keeps an open declare tray on an outside click and sends nothing', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openDeclareTray();
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendDeclareSelecting).mockClear();
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      fireEvent.click(document.body);

      expect(screen.getByTestId('inline-declare-tray')).toBeTruthy();
      expect(fake.state.sendDeclareSelecting).not.toHaveBeenCalled();
      expect(fake.state.sendPartialSelection).not.toHaveBeenCalled();
    });

    it('ignores a card toggle in an open ask tray and sends nothing', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      fireEvent.click(screen.getByTestId('inline-ask-card-2_h'));

      expect(screen.getByTestId('inline-ask-card-1_h')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('inline-ask-card-2_h')).toHaveAttribute('aria-pressed', 'false');
      expect(fake.state.sendPartialSelection).not.toHaveBeenCalled();
    });

    it('ignores a card assignment in an open declare tray and sends nothing', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      const tray = openDeclareTray();
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      fireEvent.click(within(tray).getAllByTestId('declare-draggable-card')[0]);
      fireEvent.click(teammateDropSeat('p2'));

      expect(within(tray).getByText(/1\/6 assigned/)).toBeTruthy();
      expect(fake.state.sendPartialSelection).not.toHaveBeenCalled();
    });

    it('sends nothing and leaves the controls free when the declaration countdown runs out during the drop', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openDeclareTray();
      // The countdown runs on timers, so fake ones must be in place before it mounts.
      jest.useFakeTimers();
      try {
        update({
          declarationTimer: { type: 'declaration_timer', playerId: MY_PLAYER_ID, durationMs: 60_000, expiresAt: Date.now() + 1000 },
        });
        update({ wsStatus: 'reconnecting' });
        act(() => jest.advanceTimersByTime(1100));

        update({ wsStatus: 'connected', declarationTimer: null, myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });

        expect(screen.getByTestId('inline-declare-tray')).toBeInTheDocument();
        fireEvent.click(document.body);
        expect(screen.queryByTestId('inline-declare-tray')).not.toBeInTheDocument();
        expect(fake.state.sendDeclare).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the highlight on its card when another card in the declare tray is tapped', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      const tray = openDeclareTray();
      const cardLabels = () => within(tray).getAllByTestId('declare-draggable-card').map((c) => c.getAttribute('aria-label'));
      fireEvent.click(within(tray).getAllByTestId('declare-draggable-card')[0]);
      const selectedBefore = cardLabels();
      expect(selectedBefore[0]).toMatch(/, selected/);
      update({ wsStatus: 'reconnecting' });

      fireEvent.click(within(tray).getAllByTestId('declare-draggable-card')[1]);

      expect(cardLabels()).toEqual(selectedBefore);
    });
  });

  describe('cancelled selections', () => {
    it('clears the server draft when the ask is cancelled, before a declaration starts', async () => {
      const fake = fakeGameSocket();
      await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);

      fireEvent.click(document.body);
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
      openDeclareTray();

      expect(fake.state.sendClearSelection).toHaveBeenCalledTimes(1);
      expect(fake.state.sendDeclareSelecting).toHaveBeenCalledWith('low_s');
      expect(jest.mocked(fake.state.sendClearSelection).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(fake.state.sendDeclareSelecting).mock.invocationCallOrder[0]);
    });
  });

  describe('kept trays after the reconnect', () => {
    it('keeps the assignment local and resends the suit for timeout handling', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      const tray = openDeclareTray();
      fireEvent.click(within(tray).getAllByTestId('declare-draggable-card')[0]);
      fireEvent.click(teammateDropSeat('p2'));
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendDeclareSelecting).mockClear();
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      update({ wsStatus: 'connected', myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });

      expect(screen.getByTestId('inline-declare-tray')).toBeTruthy();
      expect(fake.state.sendDeclareSelecting).toHaveBeenCalledWith('low_s');
      expect(within(tray).getByText(/2\/6 assigned/)).toBeInTheDocument();
      expect(fake.state.sendPartialSelection).not.toHaveBeenCalled();
    });

    it('resends the ask tray\'s partial selection', async () => {
      const fake = fakeGameSocket();
      const update = await renderWithFake(fake, 'game-view');
      openAskTray(['1_h', '2_h']);
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      update({ wsStatus: 'connected', myHand: [...HAND], gameState: activeState(MY_PLAYER_ID) });

      expect(fake.state.sendPartialSelection).toHaveBeenCalledWith({ flow: 'ask', halfSuitId: 'low_h', cardId: '2_h' });
    });

    it('drops the ask tray when moves were played during the drop, even with the same hand', async () => {
      const fake = fakeGameSocket({ gameState: { ...activeState(MY_PLAYER_ID), moveCount: 3 } });
      const update = await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);
      update({ wsStatus: 'reconnecting' });
      jest.mocked(fake.state.sendPartialSelection).mockClear();

      update({ wsStatus: 'connected', myHand: [...HAND], gameState: { ...activeState(MY_PLAYER_ID), moveCount: 5 } });

      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
      expect(fake.state.sendPartialSelection).not.toHaveBeenCalledWith(expect.objectContaining({ flow: 'ask' }));
    });
  });


  const viewers: Array<[string, string | null, string]> = [
    ['a player', MY_PLAYER_ID, 'game-view'],
  ];

  describe.each(viewers)('a rematch that started during the drop, for %s', (_viewer, myPlayerId, liveView) => {
    async function renderUntilGameOver() {
      const fake = fakeGameSocket({ myPlayerId, myHand: myPlayerId ? HAND : [] });
      await renderWithFake(fake, liveView);

      act(() => fake.options!.onGameInit!('active'));
      expect(screen.getByTestId(liveView)).toBeTruthy();

      act(() => fake.options!.onGameOver!(GAME_OVER));
      await waitFor(() => expect(screen.getByTestId('ask-stats-table')).toBeTruthy());
      return fake;
    }

    it('clears the results screen when the next init reports an active game', async () => {
      const fake = await renderUntilGameOver();

      act(() => fake.options!.onGameInit!('active'));

      expect(screen.queryByTestId('game-completed-view')).toBeNull();
      expect(screen.getByTestId(liveView)).toBeTruthy();
    });

    it('keeps the results screen when the next init reports a completed game', async () => {
      const fake = await renderUntilGameOver();

      act(() => fake.options!.onGameInit!('completed'));

      expect(screen.getByTestId('game-completed-view')).toBeTruthy();
    });
  });

  describe.each(viewers)('the last move after a reconnect, for %s', (_viewer, myPlayerId, liveView) => {
    const lastMoveTestId = 'last-move-display';

    function carolAsksAlice(cardId: CardId, lastMove: string, batchCardIds?: CardId[]) {
      return {
        type: 'ask_result' as const,
        askerId: 'p4',
        targetId: 'p2',
        cardId,
        batchCardIds,
        success: true,
        newTurnPlayerId: 'p4',
        lastMove,
      };
    }

    async function renderOnCarolsTurn() {
      const fake = fakeGameSocket({ myPlayerId, myHand: myPlayerId ? HAND : [], gameState: activeState('p4') });
      return renderWithFake(fake, liveView);
    }

    it('shows the server\'s last move, not the summary of an ask batch from before the drop', async () => {
      const update = await renderOnCarolsTurn();
      // The batch summary shows only once the 5 s flash of the latest result has gone.
      jest.useFakeTimers();
      try {
        update({ lastAskResult: carolAsksAlice('10_c', 'Carol asked Alice for 10♣ — got it', ['10_c', '11_c']) });
        act(() => jest.advanceTimersByTime(5000));
        expect(screen.getByTestId(lastMoveTestId).textContent).toBe('Carol asked Alice for 10♣ and J♣ — got 10♣');

        update({ wsStatus: 'reconnecting' });
        update({
          wsStatus: 'connected',
          lastAskResult: null,
          gameState: activeState('p4', { lastMove: 'Carol asked Alice for J♣ — got it' }),
        });

        expect(screen.getByTestId(lastMoveTestId).textContent).toBe('Carol asked Alice for J♣ — got it');
      } finally {
        jest.useRealTimers();
      }
    });

    it('shows an ask result identical to the last one before the drop', async () => {
      const update = await renderOnCarolsTurn();
      // The flash of the first result must be gone, or it would hide whether the repeat was shown.
      jest.useFakeTimers();
      try {
        update({ lastAskResult: carolAsksAlice('10_c', 'Carol asked Alice for 10♣ — got it') });
        act(() => jest.advanceTimersByTime(5000));
        update({ wsStatus: 'reconnecting' });
        update({
          wsStatus: 'connected',
          lastAskResult: null,
          gameState: activeState('p4', { lastMove: 'Bob asked Carol for 2♠ — denied' }),
        });
        expect(screen.getByTestId(lastMoveTestId).textContent).toBe('Bob asked Carol for 2♠ — denied');

        update({ lastAskResult: carolAsksAlice('10_c', 'Carol asked Alice for 10♣ — got it') });

        expect(screen.getByTestId(lastMoveTestId).textContent).toBe('Carol asked Alice for 10♣ — got it');
      } finally {
        jest.useRealTimers();
      }
    });

    it('starts a new ask summary after the reconnect instead of extending one from before the drop', async () => {
      const update = await renderOnCarolsTurn();
      update({ lastAskResult: carolAsksAlice('10_c', 'Carol asked Alice for 10♣ — got it') });
      update({ wsStatus: 'reconnecting' });
      update({ wsStatus: 'connected', lastAskResult: null });

      update({ lastAskResult: carolAsksAlice('11_c', 'Carol asked Alice for J♣ — got it') });

      expect(screen.getByTestId(lastMoveTestId).textContent).toBe('Carol asked Alice for J♣ — got it');
    });
  });

  it('clears a completed room status when an init reports an active game', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });
    const fake = fakeGameSocket();
    await renderWithFake(fake, 'game-completed-view');
    await waitFor(() => expect(screen.getByTestId('ask-stats-table')).toBeTruthy());

    act(() => fake.options!.onGameInit!('active'));

    expect(screen.getByTestId('game-view')).toBeTruthy();
  });

  describe('the results screen', () => {
    const OPEN_VOTE = {
      type: 'rematch_vote_update' as const,
      yesCount: 0,
      noCount: 0,
      totalCount: 6,
      humanCount: 6,
      majority: 4,
      majorityReached: false,
      majorityDeclined: false,
      votes: {},
      playerVotes: players6.map((p) => ({ playerId: p.playerId, displayName: p.displayName, isBot: false, vote: null })),
    };
    const COMPLETED = activeState(null, { status: 'completed', winner: 1, scores: { team1: 5, team2: 3 } });

    async function renderResults(overrides: Partial<UseGameSocketReturn>) {
      mockGetRoomByCode.mockResolvedValue({ room: buildRoom('completed') });
      const fake = fakeGameSocket({ gameState: COMPLETED, rematchVote: OPEN_VOTE, ...overrides });
      await renderWithFake(fake, 'game-completed-view');
      await waitFor(() => expect(screen.getByTestId('ask-stats-table')).toBeTruthy());
      return fake;
    }

    it('shows the bar and disables the rematch vote while reconnecting', async () => {
      const fake = await renderResults({ wsStatus: 'reconnecting' });

      expect(screen.getByTestId('ws-reconnecting-banner')).toBeTruthy();
      expect(screen.getByTestId('rematch-yes-btn')).toBeDisabled();
      expect(screen.getByTestId('rematch-no-btn')).toBeDisabled();
      fireEvent.click(screen.getByTestId('rematch-yes-btn'));
      expect(fake.state.sendRematchVote).not.toHaveBeenCalled();
    });

    it('says why the rematch vote is disabled after the socket stops for good', async () => {
      await renderResults({ wsStatus: 'error', error: 'This game was opened in another tab or window.' });

      expect(screen.getByTestId('ws-error-banner').textContent).toBe('⚠️This game was opened in another tab or window.');
      expect(screen.getByTestId('rematch-yes-btn')).toBeDisabled();
    });

    it('shows no error to a visitor who never had a seat', async () => {
      await renderResults({ wsStatus: 'error', error: 'Player not in game', myPlayerId: null, myHand: [] });

      expect(screen.queryByTestId('ws-error-banner')).toBeNull();
    });
  });

  describe('the turn of a player who declared', () => {
    const turnClock = (expiresAt: number) => ({
      type: 'turn_timer' as const, playerId: MY_PLAYER_ID, durationMs: 60_000, expiresAt,
    });

    it('is marked at the seat again when the player keeps it', async () => {
      const start = Date.now();
      const fake = fakeGameSocket({ turnTimer: turnClock(start + 60_000) });
      const update = await renderWithFake(fake, 'game-view');
      const mySeat = () => document.querySelector(`[data-seat-index][data-player-id="${MY_PLAYER_ID}"]`);
      expect(mySeat()).toHaveAttribute('data-active-turn', 'true');

      const tray = openDeclareTray();
      for (const card of within(tray).getAllByTestId('declare-draggable-card')) {
        fireEvent.click(card);
        fireEvent.click(teammateDropSeat('p2'));
      }
      fireEvent.click(screen.getByTestId('inline-declare-confirm'));
      expect(fake.state.sendDeclare).toHaveBeenCalledTimes(1);
      expect(mySeat()).not.toHaveAttribute('data-active-turn');

      update({ turnTimer: null });
      expect(mySeat()).not.toHaveAttribute('data-active-turn');
      update({ turnTimer: { ...turnClock(start + 90_000), playerId: 'p2' } });
      expect(mySeat()).not.toHaveAttribute('data-active-turn');
      update({ turnTimer: turnClock(start + 95_000) });
      expect(mySeat()).toHaveAttribute('data-active-turn', 'true');
    });
  });

  describe('the declaration result over the table', () => {
    const HOLDERS = { '1_d': 'p4', '2_d': 'p5', '3_d': 'p5', '4_d': 'p6', '5_d': MY_PLAYER_ID, '6_d': 'p6' };
    const failed = (): DeclarationReveal => ({
      type: 'declarationFailed', declarerId: 'p4', halfSuitId: 'low_d', winningTeam: 1,
      assignment: { ...HOLDERS, '5_d': 'p6' }, actualHolders: HOLDERS,
      wrongAssignmentDiffs: [{ card: '5_d', claimedPlayerId: 'p6', actualPlayerId: MY_PLAYER_ID }], lastMove: '',
    });
    const result = () => screen.queryByRole('region', { name: 'Declared cards by actual holder' });

    it('says the rule when a card was wrong', async () => {
      await renderWithFake(fakeGameSocket({ declarationReveal: failed() }), 'game-view');
      expect(result()).toHaveTextContent('5 of 6 correct');
      expect(result()).toHaveTextContent('All six must be right · Team 1 scores 1 point');
    });

    it('closes on a tap and leaves the open half-suit alone', async () => {
      const fake = fakeGameSocket({ declarationReveal: failed() });
      const update = await renderWithFake(fake, 'game-view');
      openAskTray([]);
      expect(result()).toBeInTheDocument();
      fireEvent.click(result()!);
      expect(result()).toBeNull();
      expect(screen.getByTestId('inline-ask-tray')).toBeInTheDocument();

      update({ declarationReveal: failed() });
      expect(result()).toBeInTheDocument();
    });

    it('closes on Escape, after a tray or the menu that is open as well', async () => {
      await renderWithFake(fakeGameSocket({ declarationReveal: failed() }), 'game-view');
      const _escape = () => fireEvent.keyDown(document, { key: 'Escape' });
      openAskTray([]);
      _escape();
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
      expect(result()).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('game-menu-toggle'));
      _escape();
      expect(screen.getByTestId('game-menu-toggle')).toHaveAttribute('aria-expanded', 'false');
      expect(result()).toBeInTheDocument();
      expect(_escape()).toBe(false);
      expect(result()).toBeNull();
    });

    it('makes room for the opponents as soon as a card is picked', async () => {
      const fake = fakeGameSocket({ declarationReveal: failed() });
      await renderWithFake(fake, 'game-view');
      openAskTray(['1_h']);
      expect(result()).toBeNull();
      clickSeat('p4');
      expect(fake.state.sendAsk).toHaveBeenCalledWith('p4', '1_h', ['1_h']);
    });

    const right = (): DeclarationReveal => ({
      type: 'declaration_result', declarerId: MY_PLAYER_ID, halfSuitId: 'low_d', correct: true, winningTeam: 1,
      newTurnPlayerId: MY_PLAYER_ID, assignment: { ...HOLDERS, '1_d': 'p2', '2_d': 'p2', '3_d': 'p3', '4_d': 'p3', '6_d': 'p2' }, lastMove: '',
    });
    const choosing = (eligibleSameTeamIds: string[]) => ({
      declarationReveal: right(), postDeclarationHighlight: { declarerId: MY_PLAYER_ID, eligibleSameTeamIds },
    } as Partial<UseGameSocketReturn>);

    it('says nothing about the rule when every card was right', async () => {
      await renderWithFake(fakeGameSocket({ declarationReveal: right() }), 'game-view');
      expect(result()).toHaveTextContent('6 of 6 correct');
      expect(result()).not.toHaveTextContent('All six must be right');
    });

    it('does not pass the turn on the second tap of a double tap', async () => {
      const fake = fakeGameSocket(choosing([MY_PLAYER_ID, 'p2', 'p3']));
      await renderWithFake(fake, 'game-view');
      jest.useFakeTimers();
      try {
        fireEvent.click(result()!);
        expect(result()).toBeNull();
        act(() => jest.advanceTimersByTime(300));
        clickSeat('p2');
        expect(fake.state.sendChooseNextTurn).not.toHaveBeenCalled();
        act(() => jest.advanceTimersByTime(200));
        clickSeat('p2');
        expect(fake.state.sendChooseNextTurn).toHaveBeenCalledWith('p2');
      } finally {
        jest.useRealTimers();
      }
    });

    it('shows the last move again once it is closed', async () => {
      const lastMove = 'Alice declared Low Diamonds';
      await renderWithFake(fakeGameSocket({ declarationReveal: failed(), gameState: { ...activeState(MY_PLAYER_ID), lastMove } }), 'game-view');
      expect(screen.getByTestId('last-move-display')).not.toBeVisible();
      fireEvent.click(result()!);
      expect(screen.getByTestId('last-move-display')).toBeVisible();
    });

    it('goes on to the results of the game once it is closed', async () => {
      const gameState = { ...activeState(MY_PLAYER_ID), status: 'completed' as const, winner: 1 as const, scores: { team1: 5, team2: 3 } };
      await renderWithFake(fakeGameSocket({ declarationReveal: failed(), gameState }), 'game-view');
      expect(screen.queryByTestId('game-completed-view')).toBeNull();
      fireEvent.click(result()!);
      expect(screen.getByTestId('game-completed-view')).toBeInTheDocument();
    });

    it('offers to go again only to a player who has cards', async () => {
      const update = await renderWithFake(fakeGameSocket(choosing([MY_PLAYER_ID, 'p2'])), 'game-view');
      expect(screen.getByTestId('turn-pass-action-prompt')).toHaveTextContent('Tap your seat to go again, or a teammate to pass.');
      update({ ...choosing(['p2']), myHand: [] });
      expect(screen.getByTestId('turn-pass-action-prompt')).toHaveTextContent('Tap a highlighted teammate to play next.');
    });

    it.each([[MY_PLAYER_ID, 'Your turn'], ['p2', 'Passing the turn…']])('confirms the tap on seat %s', async (seat, prompt) => {
      const fake = fakeGameSocket({ ...choosing([MY_PLAYER_ID, 'p2']), declarationReveal: null });
      const update = await renderWithFake(fake, 'game-view');
      clickSeat(seat);
      expect(fake.state.sendChooseNextTurn).toHaveBeenCalledWith(seat);
      update({ postDeclarationHighlight: null, pendingTurnPassAck: true });
      expect(screen.getByTestId('turn-pass-action-prompt').textContent).toBe(prompt);
    });

    it('makes room for the teammates when a half-suit is opened to declare', async () => {
      await renderWithFake(fakeGameSocket({ declarationReveal: failed() }), 'game-view');
      openDeclareTray();
      expect(result()).toBeNull();
    });
  });

  describe('Escape', () => {
    it('closes the ask tray and goes back to the half-suit that opened it', async () => {
      const fake = fakeGameSocket();
      await renderWithFake(fake, 'game-view');
      const opener = screen.getByRole('button', { name: 'Low Hearts' });
      opener.focus();
      fireEvent.click(opener);
      expect(screen.getByTestId('ask-prompt')).toHaveTextContent('Or press Escape.');
      const card = screen.getByTestId('inline-ask-card-1_h');
      card.focus();
      fireEvent.click(card);

      fireEvent.keyDown(card, { key: 'Escape' });
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
      expect(screen.getByRole('button', { name: 'Low Hearts' })).toHaveFocus();
      expect(fake.state.sendClearSelection).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ask-declare-toggle')).toBeVisible();
    });

    it('closes open hints before the ask tray', async () => {
      await renderWithFake(fakeGameSocket(), 'game-view');
      openAskTray([]);
      const hints = screen.getByRole('button', { name: 'Hints' });
      fireEvent.click(hints);
      fireEvent.click(screen.getByTestId('inline-ask-card-1_h'));
      fireEvent.keyDown(hints, { key: 'Escape' });
      expect(hints).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTestId('inline-ask-tray')).toBeInTheDocument();
      fireEvent.keyDown(hints, { key: 'Escape' });
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });

    it('closes the ask tray while the connection is gone too, but a stray tap does not', async () => {
      const update = await renderWithFake(fakeGameSocket(), 'game-view');
      openAskTray([]);
      update({ wsStatus: 'reconnecting' });
      fireEvent.click(document.body);
      expect(screen.getByTestId('inline-ask-tray')).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    });

    it('goes back to the half-suit after a cancelled declaration too', async () => {
      await renderWithFake(fakeGameSocket(), 'game-view');
      fireEvent.click(screen.getByTestId('toggle-declare'));
      const opener = screen.getByRole('button', { name: 'Low Spades' });
      opener.focus();
      fireEvent.click(opener);
      const card = screen.getAllByTestId('declare-draggable-card')[0];
      card.focus();
      fireEvent.keyDown(card, { key: 'Escape' });
      expect(screen.queryByTestId('inline-declare-tray')).toBeNull();
      expect(screen.getByRole('button', { name: 'Low Spades' })).toHaveFocus();
    });

    it('goes back to the Declare switch when the half-suit is held whole and cannot be asked for', async () => {
      await renderWithFake(fakeGameSocket({ myHand: ['1_s', '2_s', '3_s', '4_s', '5_s', '6_s', '3_h'] }), 'game-view');
      const tray = openDeclareTray();
      expect(tray).toHaveTextContent('Or press Escape.');
      fireEvent.keyDown(tray, { key: 'Escape' });
      expect(screen.queryByTestId('inline-declare-tray')).toBeNull();
      expect(screen.getByTestId('toggle-declare')).toHaveFocus();
    });
  });

  it('reads "Reconnecting…" in the footer before the first init, with no "refresh"', async () => {
    const fake = fakeGameSocket({
      wsStatus: 'reconnecting',
      myPlayerId: null,
      myHand: [],
      players: [],
      gameState: null,
      variant: null,
      playerCount: null,
    });
    await renderWithFake(fake, 'game-view');

    const footer = screen.getByTestId('seat-status');
    expect(footer.textContent).toBe('Reconnecting…');
    expect(footer.textContent).not.toMatch(/refresh/i);
  });
});

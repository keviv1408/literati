/**
 * @jest-environment jsdom
 *
 * The real room page with the lobby socket mocked: its one recovery from a 4001,
 * its room-token choice, and the host-only Start control.
 */

import React from 'react';
import { render, screen, waitFor, within, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LobbyPlayer, UseRoomSocketOptions, WsStatus } from '@/hooks/useRoomSocket';
import type { Room } from '@/types/room';
import { cacheCreatedRoom, createPrivateLobby } from '@/components/CreateRoomModal';
import GuestNameModal from '@/components/GuestNameModal';
import { GuestProvider } from '@/contexts/GuestContext';
import * as Safety from '@/contexts/SafetyContext';
import { trackEvent } from '@/lib/analytics';
import { ApiError } from '@/lib/api';
import { takeOpeningDeal } from '@/lib/openingDeal';
import { getCachedToken, saveToken } from '@/lib/backendSession';
import { loadGuestSession, reportGuestNameRefusal, saveGuestSession } from '@/lib/guestSession';
import { saveSafetyAnswer } from '@/lib/safetyAnswer';
import { loadRoomMembership, saveRoomMembership } from '@/lib/roomMembership';
import RoomLobbyPage from '@/app/room/[roomCode]/page';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));

const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('next/navigation', () => ({
  usePathname: () => '/room/ABC123',
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

jest.mock('@/components/LobbyInviteButton', () => ({
  __esModule: true,
  default: ({ inviteLink }: { inviteLink?: string }) => <div>invite:{inviteLink ?? 'none'}</div>,
}));

let mockAccount: { user: { id: string }; access_token: string } | null = null;
jest.mock('@/contexts/AccountContext', () => ({
  ...jest.requireActual('@/contexts/AccountContext'),
  useAccount: () => ({ session: mockAccount, loading: false, displayName: mockAccount ? 'Ada' : null }),
}));

const mockGetRoomByCode = jest.fn();
const mockGetVoiceBalance = jest.fn();
const mockGetGuestBearerToken = jest.fn();
const mockValidateSession = jest.fn();
const mockSignInWithOAuth = jest.fn();
const mockStartGame = jest.fn();
const mockMakeHost = jest.fn();
const mockEmit = jest.fn();
const mockKickPlayer = jest.fn();
const mockGetSafetyState = jest.fn();
jest.mock('@/lib/safetyApi', () => ({
  getSuggestedNames: async () => ['Quiet Otter 41'],
  getSafetyState: () => mockGetSafetyState(),
}));
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({ auth: { signInWithOAuth: mockSignInWithOAuth } }),
}));
jest.mock('@/lib/api', () => {
  const actual = jest.requireActual('@/lib/api');
  return {
    ApiError: actual.ApiError,
    createRoom: actual.createRoom,
    getVoiceBalance: (...args: unknown[]) => mockGetVoiceBalance(...args),
    invalidateGuestToken: actual.invalidateGuestToken,
    getRoomByCode: (...args: unknown[]) => mockGetRoomByCode(...args),
    getGuestBearerToken: (...args: unknown[]) => mockGetGuestBearerToken(...args),
    validateSession: (...args: unknown[]) => mockValidateSession(...args),
  };
});

interface SocketState {
  wsStatus: WsStatus;
  stopCode: number | null;
}

const mockSocketCalls: UseRoomSocketOptions[] = [];
/** The token of every socket that opened, in order. */
const mockOpenedWith: string[] = [];
const mockRefusedTokens = new Set<string>();
let mockSetSocket: (state: SocketState) => void = () => {};
const mockNoPlayers: LobbyPlayer[] = [];
let mockRoster: { players: LobbyPlayer[]; reconnectingPlayers?: LobbyPlayer[]; myPlayerId: string | null } = {
  players: mockNoPlayers,
  myPlayerId: null,
};
let mockLobbyStarting = false;
let mockCheckingAccount = false;
/** What the server said last. The real hook keeps it until the next connection. */
let mockLastError: string | null = null;
const mockVoice = { voiceEnabled: false, voiceSaving: false, changeVoiceEnabled: jest.fn() };

// Stands in for the real socket: idle without a full set of credentials, refused with
// 4001 for a token the server forgot, connecting on any other new set, and otherwise
// whatever status the test drives it to.
jest.mock('@/hooks/useRoomSocket', () => {
  const { useState, useEffect } = jest.requireActual('react');
  // Stable across renders like the real hook's values, so the page's effects settle.
  const fixed = {
    isKicked: false,
    kickReason: null,
    kickPlayer: (playerId: string) => mockKickPlayer(playerId),
    makeHost: (id: string) => mockMakeHost(id),
    changeTeam: jest.fn(),
    setAvatar: jest.fn(),
    emit: (type: string) => mockEmit(type),
    reconnectingPlayers: [],
    startGame: (difficulty?: string) => mockStartGame(difficulty),
    lobbyTimer: null,
    errorSeq: 0,
    hostChangedEvent: null,
    memoryHintsEnabled: true,
    hintsSaving: false,
    changeMemoryHints: jest.fn(),
  };
  return {
    useRoomSocket: (options: UseRoomSocketOptions) => {
      mockSocketCalls.push(options);
      const [state, setState] = useState({ wsStatus: 'idle', stopCode: null });
      mockSetSocket = setState;
      const { roomCode, sessionId, bearerToken } = options;
      useEffect(() => {
        const complete = Boolean(roomCode && sessionId && bearerToken);
        if (complete) mockOpenedWith.push(bearerToken!);
        const refused = complete && mockRefusedTokens.has(bearerToken!);
        setState({
          wsStatus: refused ? 'error' : complete ? 'connecting' : 'idle',
          stopCode: refused ? 4001 : null,
        });
      }, [roomCode, sessionId, bearerToken]);
      return {
        ...fixed,
        ...mockVoice,
        ...mockRoster,
        lobbyStarting: mockLobbyStarting,
        checkingAccount: mockCheckingAccount,
        ...state,
        lastError: mockLastError ?? (state.stopCode ? `Connection closed (${state.stopCode})` : null),
      };
    },
  };
});

const ROOM: Room = {
  id: 'room-1',
  code: 'ABC123',
  invite_code: '0123456789abcdef',
  host_user_id: 'host-1',
  player_count: 6,
  card_removal_variant: 'remove_7s',
  status: 'waiting',
  players: [],
  created_at: '2026-11-26T00:00:00Z',
  updated_at: '2026-11-26T00:00:00Z',
};

const LINK = 'https://literationline.com/room/ABC123';

const SESSION = {
  isGuest: true,
  sessionId: 'sid-1',
  displayName: 'Ada',
  avatarId: null,
};

const ERROR_SCREEN_ID = 'connection-error-screen';
const ERROR_SCREEN = `[data-testid="${ERROR_SCREEN_ID}"]`;

function _lastToken(): string | null | undefined {
  return mockSocketCalls[mockSocketCalls.length - 1]?.bearerToken;
}

// The tokens the socket was handed from this call on, with consecutive repeats collapsed.
function _tokenChangesSince(index: number): Array<string | null | undefined> {
  return mockSocketCalls
    .slice(index)
    .map((c) => c.bearerToken)
    .filter((token, i, all) => i === 0 || token !== all[i - 1]);
}

// Records every time the error screen enters the DOM, even for a single commit. React
// reuses the page's root div and swaps its data-testid, so attribute records count too.
function _watchErrorScreen(): { seen: () => boolean; stop: () => void } {
  let seen = false;
  const scan = (records: MutationRecord[]) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        const target = record.target as Element;
        if (record.oldValue === ERROR_SCREEN_ID || target.getAttribute('data-testid') === ERROR_SCREEN_ID) {
          seen = true;
        }
        continue;
      }
      record.addedNodes.forEach((node) => {
        if (node instanceof Element && (node.matches(ERROR_SCREEN) || node.querySelector(ERROR_SCREEN))) {
          seen = true;
        }
      });
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-testid'],
    attributeOldValue: true,
  });
  return {
    seen: () => {
      scan(observer.takeRecords());
      return seen;
    },
    stop: () => observer.disconnect(),
  };
}

function _drive(state: SocketState) {
  act(() => mockSetSocket(state));
}

// A token from before the backend restarted, still in the guest token cache.
function _cacheStaleToken() {
  saveToken('cached-stale', Date.now() + 60 * 60_000, 'Ada', loadGuestSession()!.sessionId);
}

function _renderPage(code = 'abc123', strict = false) {
  return render(
    <GuestProvider>
      <RoomLobbyPage params={Promise.resolve({ roomCode: code })} />
    </GuestProvider>,
    { reactStrictMode: strict },
  );
}

async function _renderConnecting() {
  _renderPage();
  await waitFor(() => expect(_lastToken()).toBe('token-1'));
  await waitFor(() => expect(screen.queryByTestId('reconnecting-screen')).not.toBeInTheDocument());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAccount = null;
  mockStartGame.mockReturnValue(true);
  mockSocketCalls.length = 0;
  mockOpenedWith.length = 0;
  mockRefusedTokens.clear();
  mockRoster = { players: mockNoPlayers, myPlayerId: null };
  mockLobbyStarting = false;
  mockCheckingAccount = false;
  mockLastError = null;
  mockGetVoiceBalance.mockReset().mockResolvedValue({ remainingSeconds: 3360, totalSeconds: 3600 });
  mockVoice.voiceEnabled = false;
  mockVoice.voiceSaving = false;
  window.localStorage.clear();
  window.sessionStorage.clear();
  saveGuestSession('Ada');
  saveRoomMembership('ABC123', 'sid-0', 'player');
  mockGetRoomByCode.mockResolvedValue({ room: ROOM });
  mockValidateSession.mockResolvedValue(SESSION);
  // clearAllMocks keeps once-queues, so a value a case left unused would leak into the next.
  mockGetSafetyState.mockReset().mockRejectedValue(new Error('offline'));
  mockGetGuestBearerToken.mockReset();
  mockGetGuestBearerToken.mockResolvedValueOnce('token-1');
});

describe('the session from a successful Create', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  async function _createLobby(isGuest: boolean) {
    const recoveryKey = isGuest ? loadGuestSession()!.sessionId : null;
    const token = isGuest ? 'guest-created' : 'account-created';
    const id = isGuest ? 'guest-host' : 'account-host';
    if (isGuest) saveToken(token, Date.now() + 3_600_000, 'Ada', recoveryKey);
    else mockAccount = { user: { id }, access_token: token };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ room: { ...ROOM, host_guest_id: isGuest ? id : null, host_user_id: isGuest ? null : id } }),
    });
    await createPrivateLobby(6, 'Ada', { recoveryKey, bearerToken: isGuest ? undefined : token });
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/rooms'), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer ' + token }),
    }));
    return { id, token };
  }

  it.each([true, false])('opens the socket with the Create token and waits for the server seat (guest %s)', async (isGuest) => {
    const { id, token } = await _createLobby(isGuest);
    mockValidateSession.mockImplementation(() => new Promise(() => {}));
    const page = _renderPage('abc123', true);

    await waitFor(() => expect(mockSocketCalls.at(-1)).toMatchObject({ roomCode: ROOM.code, sessionId: id, bearerToken: token }));
    expect(mockValidateSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();

    mockRoster = { myPlayerId: id, players: [{ playerId: id, displayName: 'Ada', avatarId: null, isGuest, isHost: true }] };
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(screen.getByTestId('start-game-btn')).toBeEnabled();

    page.unmount();
    _renderPage();
    await waitFor(() => expect(mockValidateSession).toHaveBeenCalledWith(token, expect.any(Function)));
    expect(_lastToken()).toBeNull();
  });

  it('validates an account again when its Create token is refused', async () => {
    const { token } = await _createLobby(false);
    mockRefusedTokens.add(token);
    mockValidateSession.mockRejectedValue(new ApiError(401, 'Expired'));
    _renderPage();

    expect(await screen.findByTestId('session-expired-screen')).toBeVisible();
    expect(mockValidateSession).toHaveBeenCalledWith(token, expect.any(Function));
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();
  });

  it('registers the guest again when its Create token is refused', async () => {
    const { token } = await _createLobby(true);
    mockRefusedTokens.add(token);
    _renderPage();

    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
    expect(mockValidateSession).toHaveBeenCalledWith('token-1', expect.any(Function));
  });

  it('uses the current guest after the creator changes identity', async () => {
    const { token } = await _createLobby(true);
    saveGuestSession('Lin');
    _renderPage();

    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(mockSocketCalls.map(call => call.bearerToken)).not.toContain(token);
  });

  it('validates a direct link to a different room', async () => {
    const { token } = await _createLobby(false);
    mockValidateSession.mockImplementation(() => new Promise(() => {}));
    _renderPage('DEF456');

    await waitFor(() => expect(mockValidateSession).toHaveBeenCalledWith(token, expect.any(Function)));
    expect(_lastToken()).toBeNull();
  });
});

describe('room lobby recovery from a refused token', () => {
  it('registers again and reconnects with the fresh token, never showing Connection Error', async () => {
    await _renderConnecting();
    mockGetGuestBearerToken.mockResolvedValueOnce('token-2');
    const watch = _watchErrorScreen();
    const before = mockSocketCalls.length;

    _drive({ wsStatus: 'error', stopCode: 4001 });
    await waitFor(() => expect(_lastToken()).toBe('token-2'));
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(watch.seen()).toBe(false);
    watch.stop();
    expect(_tokenChangesSince(before)).toEqual(['token-1', null, 'token-2']);
  });

  it('shows Connection Error when registering again fails', async () => {
    await _renderConnecting();
    mockGetGuestBearerToken.mockRejectedValueOnce(new Error('Server down'));

    _drive({ wsStatus: 'error', stopCode: 4001 });

    expect(await screen.findByTestId('connection-error-screen')).toBeVisible();
    expect(screen.getByTestId('connection-error-retry-btn')).toBeVisible();
  });

  it('shows Connection Error on a second 4001 with no connected in between', async () => {
    await _renderConnecting();
    mockGetGuestBearerToken.mockResolvedValueOnce('token-2');

    _drive({ wsStatus: 'error', stopCode: 4001 });
    await waitFor(() => expect(_lastToken()).toBe('token-2'));
    await waitFor(() => expect(screen.queryByTestId('reconnecting-screen')).not.toBeInTheDocument());
    _drive({ wsStatus: 'error', stopCode: 4001 });

    expect(await screen.findByTestId('connection-error-screen')).toBeVisible();
    expect(screen.getByTestId('connection-error-retry-btn')).toBeVisible();
  });

  it('drops the stale cached token, so a network error cannot leave the lobby idle', async () => {
    await _renderConnecting();
    _cacheStaleToken();
    mockValidateSession.mockImplementation(async (token: string) => {
      if (token === 'cached-stale') throw new TypeError('Failed to fetch');
      return SESSION;
    });
    mockGetGuestBearerToken.mockResolvedValueOnce('token-2');
    const before = mockSocketCalls.length;

    _drive({ wsStatus: 'error', stopCode: 4001 });
    await waitFor(() => expect(_lastToken()).toBe('token-2'));

    expect(mockSocketCalls[mockSocketCalls.length - 1].sessionId).toBe('sid-1');
    expect(_tokenChangesSince(before)).toEqual(['token-1', null, 'token-2']);
    expect(mockValidateSession).not.toHaveBeenCalledWith('cached-stale');
    expect(screen.queryByTestId('connection-error-screen')).not.toBeInTheDocument();
  });
});

describe('room lobby token choice after a restart', () => {
  it("connects with the fresh token when the stored room token is the same player's", async () => {
    saveRoomMembership('ABC123', 'sid-1', 'player');
    mockRefusedTokens.add('stale-room-token');
    _cacheStaleToken();
    mockValidateSession.mockImplementation(async (token: string) => {
      if (token === 'cached-stale') throw new ApiError(401, 'Unauthorized');
      return SESSION;
    });
    mockGetGuestBearerToken.mockResolvedValueOnce('token-2');

    _renderPage();

    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(_tokenChangesSince(0)).toEqual([null, 'token-1']);
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
  });

  it("ignores the stored room token when it is another player's", async () => {
    _renderPage();

    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(_tokenChangesSince(0)).toEqual([null, 'token-1']);
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
  });
});

describe('room lobby invite link', () => {
  beforeEach(() => {
    mockGetRoomByCode.mockResolvedValue({ room: ROOM, inviteLink: LINK });
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_BUILD_TARGET;
  });

  it('offers manual retry after automatic room lookups are exhausted and keeps the guest and invite', async () => {
    jest.useFakeTimers();
    const original = loadGuestSession();
    const membership = loadRoomMembership('ABC123');
    mockGetRoomByCode.mockRejectedValue(new ApiError(503, 'Unavailable'));
    _renderPage();
    expect(await screen.findByTestId('reconnecting-screen')).toBeVisible();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await waitFor(() => expect(mockGetRoomByCode).toHaveBeenCalledTimes(attempt));
      expect(screen.queryByTestId('connection-error-screen')).toBeNull();
      fireEvent.online(window);
      await act(() => jest.advanceTimersByTimeAsync(1000));
    }
    expect(await screen.findByTestId('connection-error-screen')).toBeVisible();
    expect(screen.queryByText('Room Not Found')).toBeNull();
    expect(screen.queryByTestId('join-name-input')).toBeNull();
    expect(mockSocketCalls.every(call => !call.roomCode)).toBe(true);
    expect(loadGuestSession()).toEqual(original);
    expect(loadRoomMembership('ABC123')).toEqual(membership);
    mockGetRoomByCode.mockResolvedValue({ room: ROOM, inviteLink: LINK });
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText('invite:' + LINK)).toBeVisible();
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(5);
    expect(mockSocketCalls.at(-1)).toMatchObject({ roomCode: 'ABC123', bearerToken: 'token-1' });
    jest.useRealTimers();
  });

  it('automatically retries a failed lookup for a fresh guest before offering a seat', async () => {
    window.localStorage.clear();
    mockGetRoomByCode.mockRejectedValueOnce(new TypeError('offline'));
    _renderPage();
    expect(await screen.findByTestId('reconnecting-screen')).toBeVisible();
    expect(screen.queryByTestId('connection-error-screen')).toBeNull();
    expect(screen.queryByTestId('join-name-input')).toBeNull();
    expect(await screen.findByTestId('join-name-input', {}, { timeout: 3000 })).toBeVisible();
    expect(mockGetRoomByCode).toHaveBeenCalledTimes(2);
  });

  it('shows a missing room after a confirmed 404 without opening a socket', async () => {
    mockGetRoomByCode.mockRejectedValueOnce(new ApiError(404, 'Room not found'));
    _renderPage();
    expect(await screen.findByText('Room Not Found')).toBeVisible();
    expect(mockSocketCalls.every(call => !call.roomCode)).toBe(true);
    expect(screen.queryByTestId('join-name-input')).toBeNull();
  });

  it('directs the guest to their signed-in tab and keeps its room membership', async () => {
    await _renderConnecting();
    _drive({ wsStatus: 'connected', stopCode: null });
    saveRoomMembership('ABC123', 'signed-in-player', 'host');
    _drive({ wsStatus: 'error', stopCode: 4013 });

    expect(screen.getByRole('heading', { name: 'Continue in the tab where you signed in' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('connection-error-retry-btn')).toBeNull();
    expect(loadRoomMembership('ABC123')?.playerId).toBe('signed-in-player');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/');
  });

  it('keeps the usual connection error for a duplicate lobby tab', async () => {
    await _renderConnecting();
    _drive({ wsStatus: 'error', stopCode: 4006 });
    expect(screen.getByTestId('connection-error-screen')).toBeVisible();
    expect(screen.getByTestId('connection-error-retry-btn')).toBeVisible();
  });

  it('shows a full room and a way home when the socket refuses the last arrival', async () => {
    await _renderConnecting();
    _drive({ wsStatus: 'error', stopCode: 4009 });
    expect(await screen.findByRole('heading', { name: 'Room is full' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/');
  });

  it('tries a full room again with the same guest', async () => {
    await _renderConnecting();
    const guest = loadGuestSession();
    _drive({ wsStatus: 'error', stopCode: 4009 });
    mockGetGuestBearerToken.mockResolvedValueOnce('token-2');
    fireEvent.click(await screen.findByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(_lastToken()).toBe('token-2'));
    expect(screen.queryByRole('heading', { name: 'Room is full' })).toBeNull();
    expect(loadGuestSession()).toEqual(guest);
  });

  it('looks up a full room again for a guest who has no name yet', async () => {
    window.localStorage.clear();
    const seated = Array.from({ length: 6 }, (_, i) => ({ userId: `p${i}`, displayName: `Player ${i}`, isHost: i === 0 }));
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, players: seated } });
    _renderPage();
    const again = await screen.findByRole('button', { name: 'Try Again' });
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, players: seated.slice(1) } });
    fireEvent.click(again);
    expect(again).toBeDisabled();
    expect(await screen.findByTestId('join-name-input')).toBeVisible();
  });

  it('asks a guest named by "Play with bots" for a name before seating them', async () => {
    window.localStorage.clear();
    const bots = saveGuestSession('Guest', true);
    _renderPage();
    const name = await screen.findByTestId('join-name-input');
    expect(name).toHaveValue('');
    expect(mockGetGuestBearerToken).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'Gita' } });
    fireEvent.click(screen.getByTestId('join-room-btn'));
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(mockGetGuestBearerToken).toHaveBeenLastCalledWith('Gita', bots.sessionId, expect.any(Function));
  });

  it('does not ask for a name in a room where that guest already has a seat', async () => {
    window.localStorage.clear();
    saveGuestSession('Guest', true);
    saveRoomMembership('ABC123', 'sid-1', 'host');
    await _renderConnecting();
    expect(screen.queryByTestId('join-name-input')).toBeNull();
  });

  it('shows a held seat, counts it as taken and says goodbye on the way home', async () => {
    const player = (playerId: string, teamId: 1 | 2, isHost = false): LobbyPlayer =>
      ({ playerId, displayName: playerId, avatarId: null, isGuest: true, isHost, teamId });
    mockRoster = {
      myPlayerId: 'sid-1',
      players: [player('sid-1', 1, true)],
      reconnectingPlayers: [{ ...player('Gita', 2), isReconnecting: true }],
    };
    await _renderConnecting();
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(screen.getByLabelText('Gita, reconnecting')).toBeVisible();
    expect(screen.getByTestId('lobby-player-count')).toHaveTextContent('2/6');
    expect(screen.getByTestId('start-game-btn')).toHaveTextContent('Start with 4 bots');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
    expect(mockEmit.mock.calls).toEqual([['leave']]);
    expect(mockRouter.push).toHaveBeenCalledWith('/');
  });

  it.each([
    ['abandoned', 'Game ended early'],
    ['completed', 'Game finished'],
    ['cancelled', 'Lobby closed'],
  ])('shows the %s room state before asking a guest to join', async (status, heading) => {
    window.localStorage.clear();
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, status } });
    _renderPage();
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.queryByTestId('join-name-input')).toBeNull();
    const mail = new URL(screen.getByRole('link', { name: 'Report a problem' }).getAttribute('href')!);
    expect(mail.searchParams.get('subject')).toBe('Literati problem (ABC123)');
    expect(screen.queryByTestId('connection-error-retry-btn')).toBeNull();
    expect(mockSocketCalls.every(call => !call.roomCode)).toBe(true);
  });

  it('takes a player of the finished game back to its results and keeps their room note', async () => {
    saveRoomMembership('ABC123', 'sid-1', 'player');
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, status: 'completed' } });
    _renderPage();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/game/ABC123'));
    expect(screen.queryByTestId('closed-lobby')).toBeNull();
    expect(loadRoomMembership('ABC123')?.playerId).toBe('sid-1');
  });

  it.each([[4011, 'Game finished'], [4012, 'Game ended early']] as const)(
    'shows the final room state if admission closes with %i', async (stopCode, heading) => {
      await _renderConnecting();
      _drive({ wsStatus: 'error', stopCode });
      expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
      expect(screen.queryByTestId('connection-error-retry-btn')).toBeNull();
    },
  );

  it('follows the invite to the game if the host starts during admission', async () => {
    await _renderConnecting();
    _drive({ wsStatus: 'error', stopCode: 4007 });
    expect(mockRouter.replace).toHaveBeenCalledWith('/game/ABC123');
    expect(screen.queryByTestId('connection-error-screen')).toBeNull();
  });

  it('passes the public invite link to the Android lobby immediately after room creation', async () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    cacheCreatedRoom(ROOM);

    await _renderConnecting();
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(await screen.findByText(`invite:${LINK}`)).toBeVisible();
  });

  it.each(['waiting', 'starting', 'in_progress'] as const)('enters an Android bot game once when its background room lookup returns %s', async status => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    cacheCreatedRoom(ROOM, true);
    let finishLookup!: (result: { room: Room; inviteLink: string }) => void;
    mockGetRoomByCode.mockReturnValueOnce(new Promise(resolve => { finishLookup = resolve; }));
    mockRoster = {
      myPlayerId: 'sid-1',
      players: [{ playerId: 'sid-1', displayName: 'Ada', avatarId: null, isHost: true, isGuest: true }],
    };
    const { unmount } = _renderPage();
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(mockStartGame).toHaveBeenCalledTimes(1);
    mockLobbyStarting = true;
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(mockRouter.replace).toHaveBeenCalledWith('/?game=ABC123');
    expect(takeOpeningDeal(ROOM.code)?.status).toBe('in_progress');

    await act(async () => finishLookup({ room: { ...ROOM, status }, inviteLink: LINK }));
    _drive({ wsStatus: 'error', stopCode: 4007 });
    expect(mockRouter.replace).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(takeOpeningDeal(ROOM.code)).toBeNull();

    unmount();
    mockLobbyStarting = false;
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, status: 'in_progress' }, inviteLink: LINK });
    _renderPage();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledTimes(2));
    expect(mockRouter.replace).toHaveBeenLastCalledWith('/?game=ABC123');
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(takeOpeningDeal(ROOM.code)).toBeNull();
  });

  it('passes the public invite link to the Android lobby without a cached room', async () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';

    await _renderConnecting();
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(await screen.findByText(`invite:${LINK}`)).toBeVisible();
  });

  it('skips the room lookup when the web lobby has a cached room', async () => {
    delete process.env.NEXT_PUBLIC_BUILD_TARGET;
    cacheCreatedRoom(ROOM);
    mockGetGuestBearerToken.mockResolvedValue('token-1');

    _renderPage('abc123', true);
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(await screen.findByText('invite:none')).toBeVisible();
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
  });
});

describe('room lobby controls', () => {
  const _player = (playerId: string, displayName: string, isHost: boolean): LobbyPlayer => ({
    playerId,
    displayName,
    avatarId: null,
    isGuest: true,
    isHost,
  });

  async function _renderLobby(players: LobbyPlayer[], query = '') {
    window.history.replaceState({}, '', `/room/abc123${query}`);
    mockRoster = { players, myPlayerId: 'p-ada' };
    await _renderConnecting();
    _drive({ wsStatus: 'connected', stopCode: null });
  }

  it.each([[true, 1], [false, 2], [false, 6]] as const)('counts a confirmed start once (home bots %s, humans %i)', async (fromHome, humanCount) => {
    if (fromHome) cacheCreatedRoom(ROOM, true);
    const host = _player('p-ada', 'Ada', true);
    const humans = [host, ...Array.from({ length: humanCount - 1 }, (_, i) => _player('p' + i, 'Friend', false))];
    await _renderLobby(humans);
    if (!fromHome) fireEvent.click(screen.getByTestId('start-game-btn'));
    expect(trackEvent).not.toHaveBeenCalled();
    expect(takeOpeningDeal(ROOM.code)).toBeNull();
    const bots = Array.from({ length: 6 - humans.length }, (_, i) => ({ ..._player('b' + i, 'Bot', false), isBot: true }));
    mockRoster.players = [...humans, ...bots];
    mockLobbyStarting = true;
    _drive({ wsStatus: 'connected', stopCode: null });
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(mockRouter.replace).toHaveBeenCalledWith('/game/ABC123');
    expect(takeOpeningDeal(ROOM.code)).toEqual({
      code: ROOM.code, player_count: ROOM.player_count, card_removal_variant: ROOM.card_removal_variant, status: 'in_progress',
    });
    expect(jest.mocked(trackEvent).mock.calls).toEqual([['lobby_game_started', {
      player_count: 6, human_count: humans.length, bot_count: bots.length, started_from_home_with_bots: fromHome,
    }]]);
  });

  it('counts a submitted invite only on admission and leaves the start event to the host', async () => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/room/ABC123?invite=1');
    _renderPage('ABC123', true);
    fireEvent.change(await screen.findByTestId('join-name-input'), { target: { value: 'Invitee' } });
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy.html');
    fireEvent.click(screen.getByTestId('join-room-btn'));
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(trackEvent).not.toHaveBeenCalled();
    mockRoster = { players: [_player('sid-1', 'Invitee', false)], myPlayerId: 'sid-1' };
    _drive({ wsStatus: 'connected', stopCode: null });
    mockLobbyStarting = true;
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(jest.mocked(trackEvent).mock.calls).toEqual([['invite_joined', { player_count: 6 }]]);
  });

  it.each([['?invite=1', 'new', 1], ['', 'new', 0], ['?invite=1', 'sid-0', 0]])(
    'attributes a saved guest admitted with query %s and seat %s', async (query, id, count) => {
      window.history.replaceState({}, '', '/room/ABC123' + query);
      await _renderConnecting();
      // The cached sid-0 seat represents a refresh or reconnect of an admitted player.
      mockRoster = { players: [_player(String(id), 'Ada', false)], myPlayerId: String(id) };
      _drive({ wsStatus: 'connected', stopCode: null });
      expect(jest.mocked(trackEvent).mock.calls.filter(([event]) => event === 'invite_joined')).toHaveLength(count);
    });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('lets a guest host change voice only when two signed-in humans are seated', async () => {
    const host = _player('p-ada', 'Ada', true);
    const bot = { ..._player('bot-1', 'Bot', false), isBot: true, isGuest: false };
    const member = { ..._player('p-asha', 'Asha', false), isGuest: false };
    mockVoice.voiceEnabled = true;
    await _renderLobby([host, bot, member]);
    expect(screen.queryByRole('switch', { name: 'Voice chat' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in for voice' })).toBeEnabled();

    mockRoster.players = [host, bot, member, { ..._player('p-lin', 'Lin', false), isGuest: false }];
    _drive({ wsStatus: 'connected', stopCode: null });
    const toggle = screen.getByRole('switch', { name: 'Voice chat' });
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(mockVoice.changeVoiceEnabled).toHaveBeenCalledWith(false);
    expect(mockGetVoiceBalance).not.toHaveBeenCalled();

    mockVoice.voiceSaving = true;
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId('start-game-btn')).toBeDisabled();

    mockVoice.voiceSaving = false;
    _drive({ wsStatus: 'disconnected', stopCode: null });
    expect(toggle).toBeDisabled();
    _drive({ wsStatus: 'connected', stopCode: null });
    fireEvent.click(screen.getByTestId('start-game-btn'));
    expect(toggle).toBeDisabled();
  });

  it('shows an exhausted host their own limit and keeps the room voice switch on', async () => {
    mockVoice.voiceEnabled = true;
    mockGetVoiceBalance.mockResolvedValue({ remainingSeconds: 0, totalSeconds: 10800 });
    const members = [_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]
      .map(player => ({ ...player, isGuest: false }));
    await _renderLobby(members);
    const toggle = screen.getByRole('switch', { name: 'Voice chat' });
    await waitFor(() => expect(toggle).toHaveAccessibleDescription(/You’ve used all 180 voice minutes this month/));
    expect(mockGetVoiceBalance).toHaveBeenCalledWith('token-1', expect.any(AbortSignal));
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(screen.getByTestId('start-game-btn')).toBeEnabled();
  });

  it.each(['positive', 'unavailable'])('shows connected-time guidance when the balance is %s', async state => {
    mockVoice.voiceEnabled = true;
    if (state === 'unavailable') mockGetVoiceBalance.mockRejectedValue(new Error('offline'));
    await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)]
      .map(player => ({ ...player, isGuest: false })));
    await waitFor(() => expect(mockGetVoiceBalance).toHaveBeenCalled());
    expect(screen.getByText(/Only time in the call counts/)).toBeVisible();
    expect(screen.queryByText(/You’ve used all 180/)).toBeNull();
  });

  it.each([
    ['reserved', 'There aren’t enough voice minutes left this month.'],
    ['exhausted', 'Literati has used all its voice minutes for this month. You can still play. Voice chat returns next month.'],
  ])('shows the shared pool message when the pool is %s', async (poolStatus, message) => {
    mockVoice.voiceEnabled = true;
    mockGetVoiceBalance.mockResolvedValue({ remainingSeconds: 3360, totalSeconds: 3600, poolStatus });
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]
      .map(player => ({ ...player, isGuest: false })));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByTestId('start-game-btn')).toBeEnabled();
  });

  describe('for a teenager', () => {
    let safety: jest.SpyInstance;
    beforeEach(() => {
      safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, ageGroup: '13_to_17' });
      mockVoice.voiceEnabled = true;
    });
    afterEach(() => safety.mockRestore());

    it.each([['guest', true], ['member', false]] as const)('says nothing about voice or custom lines to a %s', async (_kind, isGuest) => {
      await _renderLobby([{ ..._player('p-ada', 'Ada', false), isGuest }, ...['p-asha', 'p-lin'].map(id => ({ ..._player(id, 'Asha', id === 'p-asha'), isGuest: false }))]);
      await screen.findByTestId('waiting-for-host');
      expect(document.body).not.toHaveTextContent(/voice|taunt/i);
      expect(mockGetVoiceBalance).not.toHaveBeenCalled();
    });

    it('keeps the room’s voice switch for a host, for the others, without an offer to join', async () => {
      await _renderLobby([_player('p-ada', 'Ada', true), ...['p-asha', 'p-lin'].map(id => ({ ..._player(id, 'Asha', false), isGuest: false }))]);
      const toggle = screen.getByRole('switch', { name: 'Voice chat' });
      expect(toggle).toHaveAccessibleDescription('Voice chat needs at least two signed-in players.');
      fireEvent.click(toggle);
      expect(mockVoice.changeVoiceEnabled).toHaveBeenCalledWith(false);
      expect(document.body).not.toHaveTextContent(/sign in/i);
    });
  });

  it('tells a player whose voice is off about that instead of the minutes, and explains it', async () => {
    const explainVoiceOff = jest.fn().mockResolvedValue(true);
    const safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, explainVoiceOff, restrictionOn: () => ({ kind: 'voice', until: null }) });
    try {
      mockVoice.voiceEnabled = true;
      await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)].map(player => ({ ...player, isGuest: false })));
      expect(screen.queryByText(/Only time in the call counts/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Voice chat is off for you' }));
      expect(explainVoiceOff).toHaveBeenCalledTimes(1);
    } finally {
      safety.mockRestore();
    }
  });

  it('shows a read-only voice setting to a non-host', async () => {
    await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)]);
    expect(screen.getByText('Voice chat')).toBeVisible();
    expect(screen.queryByRole('switch', { name: 'Voice chat' })).toBeNull();
  });


  it('shows the guest tip only after seating, keeps it in Strict Mode and skips it on a second room visit', async () => {
    mockGetGuestBearerToken.mockResolvedValue('token-1');
    const first = _renderPage('abc123', true);
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(screen.queryByRole('button', { name: 'Dismiss sign-in tip' })).toBeNull();

    mockRoster = { players: [_player('p-ada', 'Ada', true)], myPlayerId: 'p-ada' };
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(await screen.findByText(/Sign in to join voice chat and set custom taunts/)).toBeVisible();
    first.unmount();

    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, code: 'DEF456' } });
    _renderPage('def456', true);
    await waitFor(() => expect(mockSocketCalls.at(-1)?.roomCode).toBe('DEF456'));
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(await screen.findByRole('button', { name: 'Sign in for voice' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Dismiss sign-in tip' })).toBeNull();
  });

  it('lets a guest sign in from the voice row with the lobby still open', async () => {
    const replace = jest.fn();
    const popup = { opener: window, location: { replace } };
    const open = jest.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    mockSignInWithOAuth.mockResolvedValue({ data: { url: 'https://accounts.google.com/' }, error: null });
    try {
      await _renderLobby([_player('p-ada', 'Ada', false)]);
      fireEvent.click(screen.getByRole('button', { name: 'Sign in for voice' }));
      expect(screen.getByText(/Keep this lobby open/)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Sign in with email' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
      await waitFor(() => expect(replace).toHaveBeenCalledWith('https://accounts.google.com/'));
      expect(popup.opener).toBeNull();
      expect(mockSignInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: new URL('/auth/callback', window.location.origin).href, skipBrowserRedirect: true },
      });
    } finally {
      open.mockRestore();
    }
  });

  it('allows an Android guest to dismiss the tip without offering unavailable web sign-in', async () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    try {
      await _renderLobby([_player('p-ada', 'Ada', false)]);
      const entry = new URL(screen.getByRole<HTMLAnchorElement>('link', { name: 'Sign in for voice' }).href);
      expect(entry.pathname + entry.search).toBe('/settings?room=ABC123');
      expect(screen.getByText(/Open literationline\.com in a browser and sign in from your profile/)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss sign-in tip' }));
      expect(screen.queryByText(/Open literationline\.com in a browser/)).toBeNull();
    } finally {
      delete process.env.NEXT_PUBLIC_BUILD_TARGET;
    }
  });

  it.each([
    [false, ''],
  ] as const)('skips the guest tip for an account seat (guest %s, query %s)', async (isGuest, query) => {
    await _renderLobby([{ ..._player('p-ada', 'Ada', false), isGuest }], query);
    expect(screen.queryByRole('button', { name: 'Dismiss sign-in tip' })).toBeNull();
  });

  it('copies just the room code from the lobby heading', async () => {
    const user = userEvent.setup();
    await _renderLobby([_player('p-ada', 'Ada', true)]);
    await user.click(await screen.findByRole('button', { name: 'Copy room code' }));
    expect(await navigator.clipboard.readText()).toBe('ABC123');
    expect(screen.getByText('Copied')).toBeVisible();
  });

  it('selects the code for manual copying when the clipboard is unavailable', async () => {
    const user = userEvent.setup();
    jest.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
    await _renderLobby([_player('p-ada', 'Ada', true)]);
    await user.click(await screen.findByRole('button', { name: 'Copy room code' }));
    const code = screen.getByRole('textbox', { name: 'Room code' }) as HTMLInputElement;
    expect(code).toHaveFocus();
    expect(code.value.slice(code.selectionStart!, code.selectionEnd!)).toBe('ABC123');
    expect(screen.getByText('Select and copy the code')).toBeVisible();
  });

  it('shows the join in progress and keeps the saved host role until its own roster arrives', async () => {
    saveRoomMembership('ABC123', 'p-ada', 'host');
    await _renderConnecting();
    expect(screen.getByTestId('reconnecting-banner')).toHaveTextContent('Joining…');
    mockRoster.myPlayerId = 'p-ada';
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(loadRoomMembership('ABC123')).toMatchObject({ playerId: 'p-ada', role: 'host' });

    mockRoster.players = [_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)];
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(loadRoomMembership('ABC123')).toMatchObject({ playerId: 'p-ada', role: 'player' });
    expect(screen.queryByTestId('start-game-btn')).toBeNull();
  });

  it('starts a new host lobby on Medium without changing the selector', async () => {
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]);

    expect(await screen.findByRole('radio', { name: 'Medium' })).toBeChecked();
    expect(screen.queryByTestId('waiting-for-host')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start with 4 bots' }));
    expect(mockStartGame).toHaveBeenCalledWith('medium');
  });

  it.each([
    ['{ArrowLeft}', 'Easy', 'easy'],
    ['{ArrowRight}', 'Hard', 'hard'],
  ])('starts with the difficulty the host picked using %s', async (key, label, difficulty) => {
    const user = userEvent.setup();
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]);
    const medium = await screen.findByRole('radio', { name: 'Medium' });
    medium.focus();
    await user.keyboard(key);
    const selected = screen.getByRole('radio', { name: label });
    expect(selected).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Start with 4 bots' }));
    expect(mockStartGame).toHaveBeenCalledWith(difficulty);
    expect(selected).toBeDisabled();
  });

  it.each([
    [5, 'Start with 1 bot'],
    [6, 'Start game'],
  ] as const)('labels the start action for %i seated players', async (count, label) => {
    const guests = Array.from({ length: count - 1 }, (_, i) => _player(`p-${i}`, `Guest ${i}`, false));
    await _renderLobby([_player('p-ada', 'Ada', true), ...guests]);

    expect(await screen.findByRole('button', { name: label })).toBeEnabled();
  });

  it('lets the host press Start again after the socket drops and reconnects', async () => {
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]);
    fireEvent.click(await screen.findByTestId('start-game-btn'));
    expect(screen.getByTestId('start-game-btn')).toBeDisabled();

    _drive({ wsStatus: 'disconnected', stopCode: null });
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(screen.getByTestId('start-game-btn')).toBeEnabled();
  });

  it('leaves the avatar pictures out while "Play with bots" passes through, and offers them if the game does not start', async () => {
    cacheCreatedRoom(ROOM, true);
    await _renderLobby([_player('p-ada', 'Ada', true)]);
    expect(mockStartGame).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('avatar-picker')).not.toBeInTheDocument();

    _drive({ wsStatus: 'disconnected', stopCode: null });
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(screen.getByTestId('avatar-picker')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('start-game-btn'));
    expect(screen.getByTestId('avatar-picker')).toBeInTheDocument();
  });

  it('leaves the bots of a "Play with bots" game to the table', async () => {
    cacheCreatedRoom(ROOM, true);
    const host = { ..._player('p-ada', 'Ada', true), teamId: 1 as const };
    await _renderLobby([host]);
    const bots = Array.from({ length: 5 }, (_, i) => ({ ..._player('b' + i, 'Bot', false), isBot: true, teamId: i < 3 ? 2 as const : 1 as const }));
    mockRoster.players = [host, ...bots];
    mockLobbyStarting = true;
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(mockRouter.replace).toHaveBeenCalledWith('/game/ABC123');
    expect(screen.getAllByLabelText(/^Avatar for/).map(seat => seat.getAttribute('aria-label'))).toEqual(['Avatar for Ada']);
  });

  it('offers the avatars when a friend is already in the room "Play with bots" opened', async () => {
    cacheCreatedRoom(ROOM, true);
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]);
    expect(mockStartGame).not.toHaveBeenCalled();
    expect(screen.getByTestId('avatar-picker')).toBeInTheDocument();
  });

  it('tells a non-host which player they are waiting for', async () => {
    await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)]);

    expect(await screen.findByTestId('waiting-for-host')).toHaveTextContent(
      /^Waiting for Asha to start the game$/,
    );
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Bot difficulty' })).not.toBeInTheDocument();
  });

  it('tells a non-host they are waiting for a host when nobody is flagged host', async () => {
    await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', false)]);

    expect(await screen.findByTestId('waiting-for-host')).toHaveTextContent(/^Waiting for a host\u2026$/);
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();
  });

  it('lets only the host hand the lobby to another player', async () => {
    await _renderLobby([_player('p-ada', 'Ada', true), _player('p-asha', 'Asha', false)]);

    fireEvent.click(await screen.findByRole('button', { name: 'Make Asha the host' }));
    expect(mockMakeHost.mock.calls).toEqual([['p-asha']]);
    expect(screen.queryByRole('button', { name: 'Make Ada the host' })).not.toBeInTheDocument();

    mockRoster = { players: [_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)], myPlayerId: 'p-ada' };
    _drive({ wsStatus: 'connected', stopCode: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Make / })).not.toBeInTheDocument());
  });

  it('shows no host line and no button until the roster holds this player', async () => {
    await _renderLobby([]);

    expect(await screen.findByTestId('start-game-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('waiting-for-host')).not.toBeInTheDocument();
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();

    mockRoster = { players: [_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)], myPlayerId: 'p-ada' };
    _drive({ wsStatus: 'connected', stopCode: null });

    expect(await screen.findByTestId('waiting-for-host')).toHaveTextContent(/^Waiting for Asha to start the game$/);
    expect(screen.queryByTestId('start-game-btn')).not.toBeInTheDocument();
  });

  it('shows a non-host only the starting notice once the game is starting', async () => {
    mockLobbyStarting = true;
    await _renderLobby([_player('p-ada', 'Ada', false), _player('p-asha', 'Asha', true)]);

    // In the bar that stays on screen, where the waiting line was.
    expect(within(await screen.findByTestId('start-game-panel')).getByTestId('game-starting-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('waiting-for-host')).not.toBeInTheDocument();
  });

  describe('removing a player', () => {
    beforeEach(() => {
      HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      HTMLDialogElement.prototype.close = function () { this.open = false; };
    });

    it('asks the host first and names the player', async () => {
      await _renderLobby([_player('p-ada', 'Ada', true), _player('p-raj', 'Raj', false), _player('p-asha', 'Asha', false)]);
      fireEvent.click(await screen.findByTestId('kick-btn-p-raj'));
      const dialog = screen.getByRole('alertdialog', { name: 'Kick Raj?' });
      expect(dialog).toHaveAccessibleDescription('They cannot come back to this room.');
      expect(mockKickPlayer).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(mockKickPlayer).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('kick-btn-p-raj'));
      fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Kick Raj?' })).getByRole('button', { name: 'Kick' }));
      expect(mockKickPlayer.mock.calls).toEqual([['p-raj']]);
    });

    it('shows each player by their avatar, so two with the same name can be told apart', async () => {
      await _renderLobby([_player('p-ada', 'Ada', true), { ..._player('p-1', 'Guest', false), avatarId: 'avatar-2' }, { ..._player('p-2', 'Guest', false), avatarId: 'avatar-3' }]);
      const creature = (id: string) => screen.getByTestId(`player-row-${id}`).querySelector('[data-creature]')?.getAttribute('data-creature');
      await screen.findByTestId('player-row-p-1');
      expect(creature('p-1')).toBeTruthy();
      expect(creature('p-1')).not.toBe(creature('p-2'));
    });
  });

  it('lets an invited guest pick a language on the join form', async () => {
    window.localStorage.clear();
    _renderPage('ABC123');
    await screen.findByTestId('join-name-input');
    expect(screen.getByRole('combobox', { name: 'Language' })).toHaveValue('en');
  });

  it.each([true, false])('offers the language menu in the lobby to guests only (guest %s)', async isGuest => {
    await _renderLobby([{ ..._player('p-ada', 'Ada', false), isGuest }, _player('p-asha', 'Asha', true)]);
    await screen.findByTestId('waiting-for-host');
    expect(screen.queryAllByRole('combobox', { name: 'Language' })).toHaveLength(isGuest ? 1 : 0);
  });

  it('rejects an old spectator link before opening the room', async () => {
    mockVoice.voiceEnabled = true;
    window.history.replaceState({}, '', '/room/ABC123?spectate=1');
    _renderPage();
    expect(screen.getByText('This page could not be found')).toBeInTheDocument();
    expect(mockSocketCalls).toHaveLength(0);
    expect(mockGetRoomByCode).not.toHaveBeenCalled();
    expect(mockGetVoiceBalance).not.toHaveBeenCalled();
  });
});

describe('an invite before the player gave age and rules', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.localStorage.clear();
  });

  function _open() {
    return render(
      <GuestProvider><Safety.SafetyProvider>
        <RoomLobbyPage params={Promise.resolve({ roomCode: 'ABC123' })} />
        <GuestNameModal />
      </Safety.SafetyProvider></GuestProvider>,
    );
  }
  async function _join(age: string) {
    const join = await screen.findByTestId('join-room-btn');
    await act(async () => { fireEvent.click(join); });
    fireEvent.change(screen.getByRole('textbox', { name: 'How old are you?' }), { target: { value: age } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'I agree' })); });
  }

  it('shows no name field, then lets a teenager pick a name and seats them', async () => {
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, players: [{ userId: 'h', displayName: 'Asha', isHost: true }] } });
    _open();
    await screen.findByTestId('join-room-btn');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('You’re invited');
    expect(screen.getByTestId('no-session-screen').innerHTML).not.toContain('Asha');
    await _join('15');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use this name' })); });
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    expect(mockGetGuestBearerToken).toHaveBeenLastCalledWith('Quiet Otter 41', loadGuestSession()!.sessionId, expect.any(Function));
  });

  it('asks an adult for a name after the rules', async () => {
    _open();
    await _join('30');
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Gita' } });
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Continue as Guest' })); });
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
  });

  it('keeps a known guest off the socket until they answered, and asks for no second name', async () => {
    const guest = saveGuestSession('Ada');
    saveToken('before', Date.now() + 3_600_000, 'Ada', guest.sessionId);
    mockGetRoomByCode.mockResolvedValue({
      room: { ...ROOM, players: [{ userId: 'h', displayName: 'Asha', isHost: true }] }, viewerKnown: true,
    });
    _open();
    expect(await screen.findByRole('heading', { name: 'Asha invited you' })).toBeVisible();
    expect(screen.getByTestId('join-roster')).toHaveTextContent('Asha');
    expect(mockGetRoomByCode).toHaveBeenCalledWith('ABC123', expect.anything(), expect.any(Function), { asCaller: true });
    expect(mockSocketCalls.every(call => call.roomCode === null)).toBe(true);
    await _join('30');
    expect(getCachedToken('Ada', guest.sessionId)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(mockSocketCalls.at(-1)?.roomCode).toBe('ABC123'));
    await waitFor(() => expect(mockOpenedWith).toEqual(['token-1']));
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
  });

  it('names nobody to a guest whose token the server no longer knows', async () => {
    const guest = saveGuestSession('Ada');
    saveToken('forgotten', Date.now() + 3_600_000, 'Ada', guest.sessionId);
    mockGetRoomByCode.mockResolvedValue({
      room: { ...ROOM, players: [{ userId: 'h', displayName: 'Asha', isHost: true }] }, viewerKnown: false,
    });
    _open();
    await screen.findByTestId('join-room-btn');
    expect(mockGetRoomByCode).toHaveBeenCalledWith('ABC123', expect.anything(), expect.any(Function), { asCaller: true });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('You’re invited');
    expect(screen.getByTestId('no-session-screen').innerHTML).not.toContain('Asha');
  });

  it('goes from the answer to the name picker in one press for a known guest under 18', async () => {
    const guest = saveGuestSession('Ada');
    mockGetGuestBearerToken.mockReset().mockImplementation(async (name: string) => `token for ${name}`);
    _open();
    await _join('15');
    expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use this name' })); });
    await waitFor(() => expect(mockOpenedWith).toEqual(['token for Quiet Otter 41']));
    expect(loadGuestSession()).toMatchObject({ displayName: 'Quiet Otter 41', sessionId: guest.sessionId });
    expect(mockGetGuestBearerToken).toHaveBeenLastCalledWith('Quiet Otter 41', guest.sessionId, expect.any(Function));
  });

  it('takes a player of a running game to it without asking', async () => {
    saveGuestSession('Ada');
    mockGetRoomByCode.mockResolvedValue({ room: { ...ROOM, status: 'in_progress' } });
    _open();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/game/ABC123'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('join-room-btn')).toBeNull();
  });

  it('registers once more when the server asks for an answer that is already here, and never loops', async () => {
    const guest = saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    saveToken('before', Date.now() + 3_600_000, 'Ada', guest.sessionId);
    mockGetGuestBearerToken.mockReset().mockResolvedValue('after');
    _open();
    await waitFor(() => expect(_lastToken()).toBe('before'));
    _drive({ wsStatus: 'error', stopCode: 4015 });
    await waitFor(() => expect(_lastToken()).toBe('after'));
    expect(screen.queryByRole('dialog')).toBeNull();
    _drive({ wsStatus: 'error', stopCode: 4015 });
    expect(await screen.findByTestId('connection-error-retry-btn')).toBeVisible();
    await act(async () => {});
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
  });

  it('asks a seated player again on the join form, also after they closed the question', async () => {
    mockAccount = { user: { id: 'member' }, access_token: 'account' };
    mockValidateSession.mockResolvedValue({ ...SESSION, isGuest: false, id: 'member' });
    mockGetSafetyState.mockResolvedValue({ ageGroup: 'adult', rulesVersion: 1, needs: null, restrictions: [] });
    mockRoster = { players: [{ playerId: 'member', displayName: 'Ada', avatarId: null, isGuest: false, isHost: false }], myPlayerId: 'member' };
    _open();
    await waitFor(() => expect(_lastToken()).toBe('account'));
    _drive({ wsStatus: 'connected', stopCode: null });
    expect(await screen.findByTestId('lobby-player-count')).toHaveTextContent(/^1/);

    mockGetSafetyState.mockResolvedValue({ ageGroup: null, rulesVersion: null, needs: 'rules', restrictions: [] });
    mockLastError = 'Reload the page or update the app to play.';
    _drive({ wsStatus: 'error', stopCode: 4015 });
    expect(await screen.findByRole('dialog', { name: 'Before you play' })).toBeVisible();
    await waitFor(() => expect(screen.queryByTestId('connection-error-screen')).toBeNull());
    expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Join room' })); });
    expect(screen.getByRole('dialog', { name: 'Before you play' })).toBeVisible();
  });

  it('tells a suspended player on the socket too', async () => {
    saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    _open();
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'error', stopCode: 4016 });
    expect(await screen.findByRole('dialog', { name: "You can't join rooms right now" })).toHaveTextContent('literati.support@gmail.com');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); });
    expect(screen.getByTestId('safety-stop')).toHaveTextContent("You can't join rooms right now");
  });

  it('lets the player join again from the stop, and says so when it still holds', async () => {
    mockGetGuestBearerToken.mockReset().mockResolvedValue('token-1');
    saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    _open();
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'error', stopCode: 4016 });
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
    const attempts = mockOpenedWith.length;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    await waitFor(() => expect(mockOpenedWith.length).toBe(attempts + 1));
    expect(screen.queryByTestId('safety-stop')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    _drive({ wsStatus: 'error', stopCode: 4016 });
    expect(await screen.findByRole('dialog', { name: "You can't join rooms right now" })).toBeVisible();
  });

  it('says that the player can join again once the suspension is over, until the next stop', async () => {
    const ADULT = { ageGroup: 'adult', rulesVersion: 1, needs: null, restrictions: [] };
    mockGetGuestBearerToken.mockReset().mockResolvedValue('token-1');
    mockGetSafetyState.mockResolvedValue(ADULT);
    saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    _open();
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'error', stopCode: 4016 });
    expect(await screen.findByRole('heading', { name: 'You can join rooms again' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText("You can't join rooms right now")).toBeNull();

    mockGetSafetyState.mockReturnValue(new Promise(() => {}));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    await waitFor(() => expect(screen.queryByTestId('safety-stop')).toBeNull());
    _drive({ wsStatus: 'error', stopCode: 4016 });
    expect(screen.getByTestId('safety-stop')).toHaveTextContent("You can't join rooms right now");
  });

  it('gives the name step back when the server refuses the name, and does not keep asking', async () => {
    saveRoomMembership('ABC123', 'sid-1', 'player');
    const { sessionId } = saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    mockGetGuestBearerToken.mockReset().mockImplementation(async (name: string) => {
      if (name !== 'Ada') return 'token-2';
      reportGuestNameRefusal();
      throw new ApiError(400, 'No', { code: 'text_refused' });
    });
    _open();
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('alert')).toHaveTextContent("You can't use that name. Try something else.");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); });
    expect(mockGetGuestBearerToken).toHaveBeenCalledTimes(1);
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Gita' } });
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Continue as Guest' })); });
    await waitFor(() => expect(_lastToken()).toBe('token-2'));
    expect(mockGetGuestBearerToken).toHaveBeenLastCalledWith('Gita', sessionId, expect.any(Function));
  });

  it('says that the account is being checked while the server cannot answer', async () => {
    mockCheckingAccount = true;
    saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    _open();
    await waitFor(() => expect(_lastToken()).toBe('token-1'));
    _drive({ wsStatus: 'disconnected', stopCode: null });
    expect(await screen.findByTestId('reconnecting-banner')).toHaveTextContent('Checking your account. Trying again.');
  });
});

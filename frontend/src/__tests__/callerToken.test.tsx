/**
 * @jest-environment jsdom
 */

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import GamePage from '@/app/game/[room-id]/page';
import RoomLobbyPage from '@/app/room/[roomCode]/page';
import { AccountProvider } from '@/contexts/AccountContext';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider } from '@/contexts/SafetyContext';
import { saveToken } from '@/lib/backendSession';
import { saveGuestSession } from '@/lib/guestSession';

const mockGetSession = jest.fn();
let mockEmit: (event: string, session: unknown) => void;
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      getSession: mockGetSession,
      onAuthStateChange: (listener: typeof mockEmit) => {
        mockEmit = listener;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ single: () => new Promise(() => {}) }) }) }),
  }),
}));
jest.mock('@/components/RewardResults', () => ({ __esModule: true, default: () => null }));
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('next/navigation', () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(),
}));

const ACCOUNT = { access_token: 'account-token', user: { id: 'account-1' } };
const room = { id: 'room-1', code: 'ABC123', player_count: 6, card_removal_variant: 'remove_7s' };
const results = {
  roomCode: 'ABC123', winner: 1, tiebreakerWinner: null, scores: { team1: 5, team2: 3 }, variant: 'remove_7s',
  declaredSuits: [], mvpPlayerId: null, playerSummaries: [],
};
const originalFetch = global.fetch;
const originalWebSocket = global.WebSocket;
let known: Record<string, object>;
let resultTokens: (string | null)[];
let roomTokens: (string | null)[];
let roomFailures: number;

async function _answer(input: RequestInfo | URL, init?: RequestInit) {
  // As the real fetch does, before it sends anything.
  init?.signal?.throwIfAborted();
  const path = String(input);
  const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? null;
  const _reply = (body: object, status = 200) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body });
  if (path.includes('/game-summary/')) {
    resultTokens.push(token);
    return _reply(results);
  }
  if (path.includes('/api/rooms/')) {
    roomTokens.push(token);
    if (roomFailures-- > 0) return _reply({ error: 'Unavailable' }, 503);
    const viewerKnown = Boolean(token && known[token]);
    const players = [{ userId: 'h', displayName: viewerKnown ? 'Asha' : 'Quiet Otter 41', isHost: true }];
    const status = window.location.pathname.startsWith('/game/') ? 'completed' : 'waiting';
    return _reply({ room: { ...room, status, players }, viewerKnown });
  }
  if (path.endsWith('/api/auth/me')) return token && known[token] ? _reply(known[token]) : _reply({ error: 'Unauthorized' }, 401);
  if (path.endsWith('/api/auth/guest')) {
    known['new-guest-token'] = { sessionId: 'guest-1', displayName: 'Ada', isGuest: true };
    return _reply({ token: 'new-guest-token', session: { expiresAt: Date.now() + 86_400_000 } });
  }
  if (path.endsWith('/api/safety/me')) return _reply({ ageGroup: null, rulesVersion: null, needs: 'rules', restrictions: [] });
  return _reply({});
}

beforeAll(() => {
  AbortSignal.timeout ??= () => new AbortController().signal;
});

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/game/ABC123');
  const { sessionId } = saveGuestSession('Ada');
  saveToken('guest-token', Date.now() + 86_400_000, 'Ada', sessionId);
  known = {
    'guest-token': { sessionId: 'guest-1', displayName: 'Ada', isGuest: true },
    'account-token': { id: 'account-1', displayName: 'Ada', isGuest: false },
  };
  resultTokens = [];
  roomTokens = [];
  roomFailures = 0;
  global.fetch = jest.fn(_answer) as unknown as typeof fetch;
  global.WebSocket = class { close() {} send() {} } as unknown as typeof WebSocket;
});

afterAll(() => {
  window.history.replaceState(null, '', '/');
  global.fetch = originalFetch;
  global.WebSocket = originalWebSocket;
});

/** Opens the results. The page learns who is signed in only from `_signedInAs`. */
async function _openResults() {
  const params = Promise.resolve({ 'room-id': 'ABC123' });
  await act(async () => { render(<AccountProvider><GuestProvider><GamePage params={params} /></GuestProvider></AccountProvider>); });
  expect(await screen.findByRole('heading', { name: /team 1 wins/i })).toBeVisible();
  expect(roomTokens).toEqual([null]);
}

async function _signedInAs(session: typeof ACCOUNT | null) {
  const before = resultTokens.length;
  await act(async () => mockEmit('INITIAL_SESSION', session));
  await waitFor(() => expect(resultTokens.length).toBeGreaterThan(before));
}

it('never loads the results as the leftover guest while the account cannot be read', async () => {
  mockGetSession.mockResolvedValue({ data: { session: null }, error: new Error('offline') });
  await _openResults();
  // The sign-in service gives up, which looks the same as signed out.
  await _signedInAs(null);
  expect(resultTokens).toEqual([null, null]);

  mockGetSession.mockResolvedValue({ data: { session: ACCOUNT }, error: null });
  await _signedInAs(ACCOUNT);
  expect(resultTokens).toEqual([null, null, 'account-token']);
});

it('loads the results again as the guest whose forgotten token was replaced', async () => {
  delete known['guest-token'];
  mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
  await _openResults();
  await _signedInAs(null);
  expect(resultTokens).toEqual(['guest-token', 'new-guest-token']);
});

it('loads the results as the guest in a game that a guest plays on in after signing in', async () => {
  window.sessionStorage.setItem('literati_guest_game', '/game/ABC123');
  mockGetSession.mockResolvedValue({ data: { session: ACCOUNT }, error: null });
  await _openResults();
  await _signedInAs(ACCOUNT);
  expect(resultTokens).toEqual(['guest-token', 'guest-token']);
});

describe('an invite', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/room/ABC123');
    jest.useFakeTimers();
  });

  afterEach(() => { jest.useRealTimers(); });

  const _wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

  async function _openInvite() {
    const params = Promise.resolve({ roomCode: 'ABC123' });
    await act(async () => {
      render(<AccountProvider><GuestProvider><SafetyProvider><RoomLobbyPage params={params} /></SafetyProvider></GuestProvider></AccountProvider>);
    });
  }

  it.each([
    ['fails', async () => { throw new Error('offline'); }],
    ['returns an error', async () => ({ data: { session: null }, error: new Error('offline') })],
    ['never answers', () => new Promise(() => {})],
  ])('names nobody to the leftover guest when the account check %s', async (_case, check) => {
    mockGetSession.mockImplementation(check);
    await _openInvite();
    await act(async () => mockEmit('INITIAL_SESSION', null));
    await _wait(2500);
    expect(roomTokens).toEqual([null]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('You’re invited');
    expect(screen.getByTestId('no-session-screen').innerHTML).not.toMatch(/Asha|Quiet Otter/);
  });

  it('is loaded as the account, also when the page opens before the account has', async () => {
    let load: (answer: object) => void = () => {};
    mockGetSession.mockReturnValue(new Promise(resolve => { load = resolve; }));
    await _openInvite();
    expect(roomTokens).toEqual([]);
    await act(async () => {
      load({ data: { session: ACCOUNT }, error: null });
      mockEmit('INITIAL_SESSION', ACCOUNT);
    });
    expect(roomTokens).toEqual(['account-token']);
    expect(screen.getByRole('heading', { name: 'Asha invited you' })).toBeVisible();
  });

  it('is loaded as the guest when nobody is signed in, also after a slow account check and a failed request', async () => {
    mockGetSession.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ data: { session: null }, error: null });
    roomFailures = 1;
    await _openInvite();
    await act(async () => mockEmit('INITIAL_SESSION', null));
    await _wait(2500);
    expect(roomTokens).toEqual([null]);
    await _wait(1000);
    expect(roomTokens).toEqual([null, 'guest-token']);
    expect(screen.getByRole('heading', { name: 'Asha invited you' })).toBeVisible();
  });

  it('is not asked for once the page has closed during the account check', async () => {
    mockGetSession.mockReturnValue(new Promise(() => {}));
    await _openInvite();
    cleanup();
    await _wait(2500);
    expect(roomTokens).toEqual([]);
  });
});

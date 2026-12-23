import { renderHook, act } from '@testing-library/react';
import posthog from 'posthog-js';
import { i18n } from '@/lib/i18n';
import { DEFAULT_BOT_DELAY_MS } from '@/types/game';
import { useGameSocket } from '@/hooks/useGameSocket';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import {
  reportPendingSocketDrop,
  trackEvent,
  trackSocketDropped,
  trackSocketRecovered,
} from '@/lib/analytics';

jest.mock('posthog-js', () => ({
  __esModule: true,
  default: { capture: jest.fn(), captureException: jest.fn() },
}));

jest.mock('@/lib/analytics', () => ({
  trackEvent: jest.fn(),
  trackGameInit: jest.fn(),
  trackGameOver: jest.fn(),
  trackSocketDropped: jest.fn(),
  reportPendingSocketDrop: jest.fn(),
  trackSocketRecovered: jest.fn(),
}));

jest.mock('@/lib/api', () => ({
  API_URL: 'http://localhost:3001',
}));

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

const wsInstances: MockWsInstance[] = [];

class MockWebSocket {
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = jest.fn((code?: number, reason?: string) => {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
  });
  send = jest.fn();
  readyState = MockWebSocket.CONNECTING;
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

beforeAll(() => {
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    writable: true,
  });
});

beforeEach(() => {
  jest.useFakeTimers();
  wsInstances.length = 0;
  // Reset, not clear: one test routes the analytics mocks to the real module.
  jest.resetAllMocks();
  localStorage.clear();
});

afterEach(() => {
  jest.useRealTimers();
});

const GAME_INIT = {
  type: 'game_init',
  myPlayerId: 'p1',
  myHand: [],
  players: [],
  gameState: { status: 'active' },
  variant: 'remove_7s',
  playerCount: 6,
};


function _latestWs(): MockWsInstance {
  return wsInstances[wsInstances.length - 1];
}

function _renderPlayer() {
  return renderHook(() => useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't' }));
}


function _open(ws: MockWsInstance) {
  act(() => {
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen?.();
  });
}

function _message(ws: MockWsInstance, data: object) {
  act(() => {
    ws.onmessage?.({ data: JSON.stringify(data) });
  });
}

function _confirm(ws: MockWsInstance, init: object = GAME_INIT) {
  _open(ws);
  _message(ws, init);
}

function _serverClose(ws: MockWsInstance, code: number) {
  act(() => {
    ws.readyState = MockWebSocket.CLOSED;
    ws.onclose?.({ code, reason: '' });
  });
}

function _advance(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function _callOrder(...fns: unknown[]): number[] {
  return fns.map((fn) => (fn as jest.Mock).mock.invocationCallOrder[0]);
}

describe('useGameSocket reconnect', () => {
  it('reports a dealt rematch once across both voters, using the new seats', () => {
    _renderPlayer();
    const first = _latestWs();
    _renderPlayer();
    const second = _latestWs();
    const players = Array.from({ length: 6 }, (_, i) => ({ playerId: 'p' + (i + 1), isBot: i >= 2 }));
    const init = (id: string) => ({ ...GAME_INIT, myPlayerId: id, players });
    const accepted = {
      type: 'rematch_vote_update', majorityReached: true,
      hostPlayerId: 'p1', votes: { bot: true, p1: true, p2: true },
      playerVotes: [
        { playerId: 'p1', isBot: false, vote: true }, { playerId: 'p2', isBot: false, vote: true },
        { playerId: 'bot', isBot: true, vote: true },
      ],
    };
    _confirm(first, init('p1'));
    _confirm(second, init('p2'));
    for (const socket of [first, second]) {
      _message(socket, accepted);
      _message(socket, { type: 'rematch_starting' });
    }
    expect(trackEvent).not.toHaveBeenCalled();
    _message(second, init('p2'));
    expect(trackEvent).not.toHaveBeenCalled();
    _message(first, init('p1'));
    _message(first, init('p1'));
    expect(jest.mocked(trackEvent).mock.calls).toEqual([['lobby_game_started', {
      player_count: 6, human_count: 2, bot_count: 4, started_from_home_with_bots: false,
    }]]);
    for (const type of ['rematch_declined', 'rematch_start']) {
      _message(first, accepted);
      _message(first, { type });
      _message(first, init('p1'));
    }
    expect(trackEvent).toHaveBeenCalledTimes(1);
    _message(first, accepted);
    _message(first, { type: 'rematch_starting' });
    _message(first, init('p1'));
    expect(trackEvent).toHaveBeenCalledTimes(2);
  });

  it('merges consecutive state and seat changes and a reconnect replaces them', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    const players = [
      { playerId: 'p1', displayName: 'Alice', cardCount: 4, isCurrentTurn: true },
      { playerId: 'p2', displayName: 'Bob', cardCount: 4, isCurrentTurn: false },
    ];
    expect(new URL(ws.url).searchParams.get('updates')).toBe('delta-v1');
    _confirm(ws, { ...GAME_INIT, players, myHand: ['1_s'], gameState: { status: 'active', currentTurnPlayerId: 'p1' } });
    _message(ws, { type: 'game_delta', state: { askHandoffFrom: 'p1' }, players: [{ playerId: 'p1', cardCount: 5 }] });
    expect(result.current.players[0]).toEqual({ ...players[0], cardCount: 5 });
    expect(result.current.gameState?.askHandoffFrom).toBe('p1');
    _message(ws, { type: 'game_delta', state: { askHandoffFrom: null, currentTurnPlayerId: 'p2' } });
    expect(result.current.gameState).toEqual({ status: 'active', currentTurnPlayerId: 'p2' });
    expect(result.current.players[1]).toEqual(players[1]);
    expect(result.current.myHand).toEqual(['1_s']);
    _serverClose(ws, 1006);
    _advance(1000);
    _confirm(_latestWs(), { ...GAME_INIT, players, myHand: ['4_h'] });
    expect(result.current.players).toEqual(players);
    expect(result.current.gameState).toEqual(GAME_INIT.gameState);
    expect(result.current.myHand).toEqual(['4_h']);
  });


  it('lets a player who comes back during the turn choice still pick a teammate', () => {
    const { result } = _renderPlayer();
    const players = ['p1', 'p2', 'p3', 'p4'].map((playerId, i) => ({ playerId, teamId: i % 2 + 1 }));
    const init = { ...GAME_INIT, players };
    const choice = { declarerId: 'p1', declarerTeamId: 1, eligibleSameTeamIds: ['p1', 'p3'] };
    _confirm(_latestWs(), init);
    _message(_latestWs(), { type: 'declaration_result', declarerId: 'p1', correct: true, eligibleNextTurnPlayerIds: ['p1', 'p3'] });
    expect(result.current.postDeclarationHighlight).toEqual(choice);

    _serverClose(_latestWs(), 1006);
    _advance(1000);
    _confirm(_latestWs(), init);
    expect(result.current.postDeclarationHighlight).toBeNull();
    _message(_latestWs(), { type: 'post_declaration_timer', declarerId: 'p1', eligiblePlayers: ['p1', 'p3'], durationMs: 30_000, expiresAt: Date.now() + 20_000 });
    expect(result.current.postDeclarationHighlight).toEqual(choice);
    _message(_latestWs(), { type: 'post_declaration_turn_selected' });
    expect(result.current.postDeclarationHighlight).toBeNull();
  });

  it('keeps the game connected on token refresh and uses the new token for the next handshake', () => {
    const { rerender } = renderHook(
      ({ bearerToken }) => useGameSocket({ roomCode: 'ABCDEF', sessionId: 'player', bearerToken }),
      { initialProps: { bearerToken: 'original' } },
    );
    const original = _latestWs();
    _confirm(original);
    rerender({ bearerToken: 'refreshed' });
    expect(wsInstances).toHaveLength(1);
    expect(original.close).not.toHaveBeenCalled();

    _serverClose(original, 1006);
    _advance(1000);
    expect(new URL(_latestWs().url).searchParams.get('token')).toBe('refreshed');
  });

  it('retranslates a server error without opening another socket or replacing the hand', async () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _confirm(ws, { ...GAME_INIT, myHand: ['5_h'] });
    _message(ws, { type: 'error', code: 'NOT_YOUR_TURN', message: 'It is not your turn' });
    const hand = result.current.myHand;
    expect(result.current.error).toBe('It is not your turn');
    try {
      await act(async () => { await i18n.changeLanguage('ja'); });
      expect(result.current.error).toMatch(/[ぁ-んァ-ヶ一-龯]/);
      expect(result.current.myHand).toBe(hand);
      expect(result.current.wsStatus).toBe('connected');
      expect(wsInstances).toHaveLength(1);
      expect(ws.close).not.toHaveBeenCalled();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
    expect(result.current.error).toBe('It is not your turn');
  });

  it('dismisses a denial on local submission before the next result arrives', () => {
    const { result } = renderHook(() => useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't' }));
    const ws = _latestWs();
    _confirm(ws);
    _message(ws, { type: 'ask_result', askerId: 'p2', targetId: 'p1', cardId: '2_h',
      success: false, newTurnPlayerId: 'p1', lastMove: 'Denied' });
    expect(result.current.nextAskAnimation?.cardId).toBe('2_h');
    act(() => result.current.sendAsk('p2', '5_s'));
    expect(result.current.nextAskAnimation).toBeNull();
    expect(result.current.lastVisibleAskResult).toBeNull();
    expect(result.current.askHistory).toHaveLength(1);
  });

  it('drops active and pending ask visuals while hidden and keeps receiving game updates', () => {
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const table = document.createElement('div');
    table.className = 'game-table-space';
    table.innerHTML = '<div data-player-id="p1"></div><div data-player-id="p2"></div>';
    document.body.append(table);
    const ask = { type: 'ask_result', askerId: 'p1', targetId: 'p2', success: true, newTurnPlayerId: 'p1', lastMove: 'Ask' };
    try {
      const { result } = renderHook(() => {
        const socket = useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't' });
        const animation = useAskResultAnimations(socket.lastVisibleAskResult, {
          nextAskAnimation: socket.nextAskAnimation, finishAskAnimation: socket.finishAskAnimation,
        });
        return { socket, animation };
      });
      const ws = _latestWs();
      _confirm(ws);
      _message(ws, { ...ask, cardId: '2_h' });
      _message(ws, { ...ask, cardId: '3_h' });
      _advance(20);
      expect(result.current.animation.askSpeechBubble?.variant).toBe('ask');
      _advance(DEFAULT_BOT_DELAY_MS - 1000);
      expect(result.current.animation.cardFlight?.cardId).toBe('2_h');
      const staleComplete = result.current.animation.clearAskAnimation;
      hidden.mockReturnValue(true);
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(result.current.socket.lastAskResult?.cardId).toBe('3_h');
      expect(result.current.socket.nextAskAnimation).toBeNull();
      expect(result.current.animation.askSpeechBubble).toBeNull();

      _message(ws, { ...ask, cardId: '4_h' });
      _message(ws, { ...ask, cardId: '5_h', success: false, newTurnPlayerId: 'p2' });
      _message(ws, { type: 'hand_update', hand: ['4_h'] });
      _message(ws, { type: 'game_state', state: { status: 'active', currentTurnPlayerId: 'p2' } });
      hidden.mockReturnValue(false);
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      _advance(3200);
      expect(result.current.socket.wsStatus).toBe('connected');
      expect(result.current.socket.askHistory).toHaveLength(4);
      expect(result.current.socket.lastAskResult?.cardId).toBe('5_h');
      expect(result.current.socket.myHand).toEqual(['4_h']);
      expect(result.current.socket.gameState?.currentTurnPlayerId).toBe('p2');
      expect(result.current.animation).toMatchObject({
        cardFlight: null, askDeniedCue: null, reactionAsk: null, askSpeechBubble: null,
      });
      _message(ws, { ...ask, cardId: '6_h' });
      _advance(20);
      expect(result.current.animation.askSpeechBubble).toMatchObject({ variant: 'ask', cards: ['6_h'] });
      _advance(DEFAULT_BOT_DELAY_MS - 1000);
      act(staleComplete);
      expect(result.current.animation.cardFlight?.cardId).toBe('6_h');
    } finally {
      hidden.mockRestore();
      table.remove();
    }
  });

  it('skips missing seats and ignores a completed flight from an earlier connection', () => {
    const table = document.createElement('div');
    table.className = 'game-table-space';
    table.innerHTML = '<div data-player-id="p1"></div><div data-player-id="p2"></div>';
    document.body.append(table);
    const ask = { type: 'ask_result', askerId: 'p1', targetId: 'p2', cardId: '3_h',
      success: true, newTurnPlayerId: 'p1', lastMove: 'p1 received 3 of hearts' };
    try {
      const { result } = renderHook(() => {
        const socket = useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't' });
        return useAskResultAnimations(socket.lastVisibleAskResult, {
          nextAskAnimation: socket.nextAskAnimation, finishAskAnimation: socket.finishAskAnimation,
        });
      });
      _confirm(_latestWs());
      _message(_latestWs(), { ...ask, targetId: 'missing' });
      _message(_latestWs(), ask);
      _advance(20);
      _advance(20);
      _advance(DEFAULT_BOT_DELAY_MS - 1000);
      expect(result.current.cardFlight?.cardId).toBe('3_h');
      const completeOldFlight = result.current.clearAskAnimation;
      _serverClose(_latestWs(), 1006);
      expect(result.current.cardFlight).toBeNull();
      _advance(1000);
      _confirm(_latestWs(), { ...GAME_INIT, askHistory: [ask] });
      _advance(20);
      expect(result.current.cardFlight).toBeNull();
      _message(_latestWs(), ask);
      _advance(20);
      _advance(DEFAULT_BOT_DELAY_MS - 1000);
      const newFlight = result.current.cardFlight;
      expect(newFlight?.cardId).toBe('3_h');
      act(completeOldFlight);
      expect(result.current.cardFlight).toBe(newFlight);
      _message(_latestWs(), { ...ask, cardId: '4_h' });
      _message(_latestWs(), { type: 'game_over' });
      _advance(20);
      expect(result.current.cardFlight).toBeNull();
      expect(result.current.reactionAsk).toBeNull();
    } finally {
      table.remove();
    }
  });

  it('reconnects in place after an unexpected close', () => {
    const { result } = _renderPlayer();
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    expect(result.current.wsStatus).toBe('reconnecting');
    expect(wsInstances).toHaveLength(1);
    _advance(1000);
    expect(wsInstances).toHaveLength(2);
  });

  it('calls the onGameInit passed on the latest render', () => {
    const first = jest.fn();
    const second = jest.fn();
    const { rerender } = renderHook(
      ({ onGameInit }) => useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't', onGameInit }),
      { initialProps: { onGameInit: first } },
    );
    const ws = _latestWs();
    _open(ws);
    rerender({ onGameInit: second });
    _message(ws, GAME_INIT);
    expect(wsInstances).toHaveLength(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('active');
  });


  it.each([
    ['onGameOver', { type: 'game_over', winner: 1, tiebreakerWinner: null, scores: { team1: 5, team2: 3 } }],
    ['onRematchStart', { type: 'rematch_start', roomCode: 'ABCDEF' }],
    ['onRematchStarting', { type: 'rematch_starting', roomCode: 'ABCDEF' }],
  ] as const)('dispatches to the latest %s without reconnecting', (name, message) => {
    const first = jest.fn();
    const second = jest.fn();
    const { rerender } = renderHook(
      ({ callback }) => useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't', [name]: callback }),
      { initialProps: { callback: first } },
    );
    const ws = _latestWs();
    _open(ws);
    rerender({ callback: second });
    _message(ws, message);
    expect(wsInstances).toHaveLength(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(message);
  });

  describe('with the real analytics module', () => {
    beforeEach(() => {
      const actual = jest.requireActual<typeof import('@/lib/analytics')>('@/lib/analytics');
      jest.mocked(trackSocketDropped).mockImplementation(actual.trackSocketDropped);
      jest.mocked(reportPendingSocketDrop).mockImplementation(actual.reportPendingSocketDrop);
      jest.mocked(trackSocketRecovered).mockImplementation(actual.trackSocketRecovered);
      process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test';
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    });

    it('sends a counted drop once when the player reloads before it heals', () => {
      const { unmount } = _renderPlayer();
      _confirm(_latestWs());
      _serverClose(_latestWs(), 1006);
      _advance(2000);
      unmount();
      // What the next page load does.
      jest.requireActual<typeof import('@/lib/analytics')>('@/lib/analytics').reportPendingSocketDrop();
      const events = jest.mocked(posthog.capture).mock.calls.map(([event]) => event);
      expect(events).toEqual(['game_socket_dropped']);
    });
  });

  it('reports connecting after open and connected only after game_init', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _open(ws);
    expect(result.current.wsStatus).toBe('connecting');
    _message(ws, GAME_INIT);
    expect(result.current.wsStatus).toBe('connected');
  });

  it('resets turn and seat state once the new socket is confirmed', () => {
    const { result } = _renderPlayer();
    const first = _latestWs();
    _confirm(first);
    // First, because a declaration result clears the declaration timer.
    _message(first, {
      type: 'declaration_result',
      declarerId: 'p1',
      halfSuitId: 'low_s',
      correct: false,
      winningTeam: 2,
      newTurnPlayerId: 'p2',
      assignment: {},
      eligibleNextTurnPlayerIds: ['p2', 'p3'],
    });
    _message(first, { type: 'declaration_timer', playerId: 'p1', durationMs: 60000, expiresAt: 1 });
    _message(first, { type: 'player_disconnected', playerId: 'p2', expiresAt: 1, reconnectWindowMs: 60000 });
    expect(result.current.reconnectWindows).toEqual({ p2: { expiresAt: 1, reconnectWindowMs: 60000 } });
    _serverClose(first, 1006);
    expect(result.current.declarationTimer).not.toBeNull();
    expect(result.current.eligibleNextTurnPlayerIds).toEqual(['p2', 'p3']);
    _advance(1000);
    _confirm(_latestWs());
    expect(result.current.declarationTimer).toBeNull();
    expect(result.current.reconnectWindows).toEqual({});
    expect(result.current.eligibleNextTurnPlayerIds).toEqual([]);
  });

  it('ends every wait for a player when the game ends', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _confirm(ws);
    _message(ws, { type: 'player_disconnected', playerId: 'p2', expiresAt: 1, reconnectWindowMs: 60000 });
    expect(result.current.reconnectWindows).toHaveProperty('p2');
    _message(ws, { type: 'game_over', winner: 1, tiebreakerWinner: null, scores: { team1: 5, team2: 3 } });
    expect(result.current.reconnectWindows).toEqual({});
  });

  it('drops the declaration clock when a new turn clock starts', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _confirm(ws);
    _message(ws, { type: 'declaration_timer', playerId: 'p1', durationMs: 120000, expiresAt: 5 });
    expect(result.current.declarationTimer).not.toBeNull();
    _message(ws, { type: 'turn_timer', playerId: 'p2', durationMs: 60000, expiresAt: 6 });
    expect(result.current.declarationTimer).toBeNull();
    expect(result.current.turnTimer).toMatchObject({ playerId: 'p2', expiresAt: 6 });
  });

  it('keeps the declaration clock the server resends after game_init on a reconnect', () => {
    const { result } = _renderPlayer();
    const first = _latestWs();
    _confirm(first);
    _message(first, { type: 'declaration_timer', playerId: 'p1', durationMs: 120000, expiresAt: 5 });
    _serverClose(first, 1006);
    _advance(1000);
    const second = _latestWs();
    _confirm(second);
    _message(second, { type: 'declaration_timer', playerId: 'p1', durationMs: 120000, expiresAt: 5 });
    expect(result.current.declarationTimer).toMatchObject({ playerId: 'p1', expiresAt: 5 });
    expect(result.current.turnTimer).toBeNull();
  });

  it('counts a drop that heals in 1 second once, then reports the recovery', () => {
    _renderPlayer();
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    _advance(1000);
    _confirm(_latestWs());
    _advance(5000);
    expect(trackSocketDropped).toHaveBeenCalledTimes(1);
    expect(trackSocketDropped).toHaveBeenCalledWith({ closeCode: 1006, detectedBy: 'close' });
    expect(reportPendingSocketDrop).toHaveBeenCalledTimes(1);
    expect(trackSocketRecovered).toHaveBeenCalledTimes(1);
    expect(trackSocketRecovered).toHaveBeenCalledWith(1, 'close');
    const [dropped, flushed, recovered] = _callOrder(trackSocketDropped, reportPendingSocketDrop, trackSocketRecovered);
    expect(dropped).toBeLessThan(flushed);
    expect(flushed).toBeLessThan(recovered);
  });

  it('counts a drop that lasts 5 seconds at 2 seconds, before it heals', () => {
    _renderPlayer();
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    _advance(1999);
    expect(trackSocketDropped).not.toHaveBeenCalled();
    _advance(1);
    expect(trackSocketDropped).toHaveBeenCalledTimes(1);
    expect(trackSocketDropped).toHaveBeenCalledWith({ closeCode: 1006, detectedBy: 'close' });
    expect(reportPendingSocketDrop).not.toHaveBeenCalled();
    const second = _latestWs();
    _open(second);
    _advance(3000);
    _message(second, GAME_INIT);
    expect(trackSocketDropped).toHaveBeenCalledTimes(1);
    expect(reportPendingSocketDrop).toHaveBeenCalledTimes(1);
    expect(trackSocketRecovered).toHaveBeenCalledWith(5, 'close');
    const [flushed, recovered] = _callOrder(reportPendingSocketDrop, trackSocketRecovered);
    expect(flushed).toBeLessThan(recovered);
  });

  it('never counts a drop when the page unmounts 1 second after it', () => {
    const { unmount } = _renderPlayer();
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    _advance(1000);
    unmount();
    _advance(5000);
    expect(trackSocketDropped).not.toHaveBeenCalled();
  });


  it('stops on a closing 4006 notice', () => {
    const { result } = _renderPlayer();
    _confirm(_latestWs());
    _message(_latestWs(), { type: 'closing', code: 4006, reason: 'Replaced by a newer connection' });
    expect(result.current.wsStatus).toBe('error');
    expect(result.current.error).toBe('This game was opened in another tab or window.');
    _advance(60000);
    expect(wsInstances).toHaveLength(1);
  });

  it('shows the new vote if the host retries after an uncertain reset', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _confirm(ws);
    _message(ws, { type: 'rematch_declined', reason: 'room_unavailable' });
    expect(result.current.rematchDeclined?.reason).toBe('room_unavailable');
    _message(ws, { type: 'rematch_vote_update', roundId: 'retry', yesCount: 0 });
    expect(result.current.rematchDeclined).toBeNull();
    expect(result.current.rematchVote?.roundId).toBe('retry');
  });

  it('marks the room abandoned when a reconnect finds the game abandoned, and keeps it after the 4005 close', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = _renderPlayer();
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    _advance(1000);
    const second = _latestWs();
    _open(second);
    _message(second, { type: 'error', code: 'GAME_ABANDONED', message: 'Game was abandoned' });
    _message(second, { type: 'closing', code: 4005, reason: 'Game abandoned' });
    expect(result.current.wsStatus).toBe('error');
    expect(result.current.roomDissolved).toEqual({ type: 'room_dissolved', reason: 'all_bots' });
    expect(warn).toHaveBeenCalledWith('[game-ws] Server error:', 'GAME_ABANDONED', 'Game was abandoned');
    warn.mockRestore();
  });

  it('sends nothing while reconnecting', () => {
    const { result } = _renderPlayer();
    const first = _latestWs();
    _confirm(first);
    _serverClose(first, 1006);
    _advance(1000);
    const second = _latestWs();
    _open(second);
    expect(result.current.wsStatus).toBe('reconnecting');
    act(() => {
      result.current.sendAsk('p2', '5_s');
      result.current.sendDeclare('low_s', { '5_s': 'p1' });
      result.current.sendChooseNextTurn('p3');
    });
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
    expect(result.current.pendingTurnPassAck).toBe(false);
  });

  it('stamps every selection message with the latest move count', () => {
    const { result } = _renderPlayer();
    const ws = _latestWs();
    _confirm(ws, { ...GAME_INIT, gameState: { status: 'active', currentTurnPlayerId: 'p1', moveCount: 4 } });
    _message(ws, { type: 'game_delta', state: { moveCount: 5 } });
    act(() => {
      result.current.sendPartialSelection({ flow: 'ask', halfSuitId: 'high_s', cardId: '8_s' });
      result.current.sendClearSelection();
      result.current.sendDeclareSelecting('low_h');
    });
    expect(ws.send.mock.calls.slice(-3).map(([frame]) => JSON.parse(frame))).toEqual([
      { type: 'partial_selection', flow: 'ask', halfSuitId: 'high_s', cardId: '8_s', moveCount: 5 },
      { type: 'partial_selection', moveCount: 5 },
      { type: 'declare_selecting', halfSuitId: 'low_h', moveCount: 5 },
    ]);
  });

  it('calls onGameInit with the game status on each game_init', () => {
    const onGameInit = jest.fn();
    renderHook(() => useGameSocket({ roomCode: 'ABCDEF', bearerToken: 't', onGameInit }));
    _confirm(_latestWs());
    _serverClose(_latestWs(), 1006);
    _advance(1000);
    _confirm(_latestWs());
    expect(onGameInit.mock.calls).toEqual([['active'], ['active']]);
  });
});

describe.each([
  ['player', _renderPlayer, GAME_INIT],
] as const)('latest move for a %s', (_viewer, renderViewer, init) => {
  const declaration = { type: 'declaration_result', declarerId: 'p1', halfSuitId: 'low_h',
    correct: false, winningTeam: 2, assignment: {}, newTurnPlayerId: 'p2', lastMove: 'Old declaration' };
  const ask = { type: 'ask_result', askerId: 'p2', targetId: 'p1', cardId: '9_s',
    success: false, newTurnPlayerId: 'p1', lastMove: 'Latest ask' };

  it('does not resurrect an older declaration when a later ask is interrupted by reconnect', () => {
    const { result } = renderViewer();
    const ws = _latestWs();
    _confirm(ws, init);
    _message(ws, declaration);
    _message(ws, ask);
    _serverClose(ws, 1006);
    expect(result.current.lastDeclareResult).toBeNull();
  });

  it('clears live moves when an abandoned snapshot supersedes them', () => {
    const { result } = renderViewer();
    const ws = _latestWs();
    _confirm(ws, init);
    _message(ws, declaration);
    _message(ws, ask);
    _message(ws, { type: 'game_state', state: { status: 'abandoned', lastMove: 'Game abandoned', lastMoveDetails: null } });
    expect(result.current.lastAskResult).toBeNull();
    expect(result.current.lastDeclareResult).toBeNull();
    expect(result.current.gameState?.lastMove).toBe('Game abandoned');
  });
});

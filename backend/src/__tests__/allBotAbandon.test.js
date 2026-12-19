'use strict';

const mockRpc = jest.fn();

jest.mock('../db/supabase', () => ({
  getSupabaseClient: () => ({
    rpc: mockRpc,
    auth: { getUser: async () => ({ data: null, error: new Error('mock') }) },
  }),
}));

jest.mock('../sessions/guestSessionStore', () => ({
  getGuestSession: () => null,
}));

jest.mock('../game/botLogic', () => ({
  decideBotMove: jest.fn().mockReturnValue({ action: 'pass' }),
  completeBotFromPartial: jest.fn().mockReturnValue({ action: 'pass' }),
  updateKnowledgeAfterAsk: jest.fn(),
  updateKnowledgeAfterDeclaration: jest.fn(),
  updateTeamIntentAfterAsk: jest.fn(),
  updateTeamIntentAfterDeclaration: jest.fn(),
}));

jest.mock('../game/rematchStore', () => ({
  initRematch: jest.fn().mockReturnValue({ yesCount: 0, noCount: 0, totalCount: 0 }),
  castVote: jest.fn(),
  getVoteSummary: jest.fn(),
  hasRematch: jest.fn().mockReturnValue(false),
  clearRematch: jest.fn(),
}));

const {
  _startReconnectWindow,
  _clearAllReconnectWindows,
  cancelBotTimer,
  cancelTurnTimer,
  RECONNECT_WINDOW_MS,
} = require('../game/gameSocketServer');
const { setGame, getGame, registerConnection, _clearAll } = require('../game/gameStore');
const { createGameState, persistGameState } = require('../game/gameState');
const { addToReclaimQueue, _clearAll: clearDisconnectStore } = require('../game/disconnectStore');

const ROOM = 'BOTEND';

function makeGame() {
  const seats = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, idx) => ({
    seatIndex: idx,
    playerId: id,
    displayName: `Player ${id}`,
    avatarId: null,
    teamId: idx % 2 === 0 ? 1 : 2,
    isBot: false,
    isGuest: false,
  }));

  const gs = createGameState({
    roomCode: ROOM,
    roomId: 'room-uuid-bot-end',
    variant: 'remove_7s',
    playerCount: 6,
    seats,
  });

  gs.status = 'active';
  gs.currentTurnPlayerId = 'nobody';
  return gs;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();

  mockRpc.mockResolvedValue({ error: null });
  _clearAll();
  clearDisconnectStore();
  _clearAllReconnectWindows();
});

afterEach(() => {
  _clearAllReconnectWindows();
  cancelBotTimer(ROOM);
  cancelTurnTimer(ROOM);
  jest.useRealTimers();
});

describe('automatic all-bot abandonment', () => {
  it('abandons the game after the last reconnect window closes with no humans left', async () => {
    const gs = makeGame();

    await persistGameState(gs, { rpc: mockRpc });
    setGame(ROOM, gs);

    for (const player of gs.players) {
      _startReconnectWindow(gs, player);
    }

    await jest.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);

    expect(getGame(ROOM)).toBeUndefined();
    expect(mockRpc).toHaveBeenCalledWith('save_game_update', expect.objectContaining({
      p_status: 'abandoned', p_checkpoint: expect.objectContaining({ status: 'abandoned' }),
    }));
    expect(mockRpc.mock.calls.filter(([, write]) => write?.p_status === 'abandoned')).toHaveLength(1);
  });

  it('evicts the game without marking it abandoned if the terminal write fails', async () => {
    const gs = makeGame();
    await persistGameState(gs, { rpc: mockRpc });
    mockRpc.mockImplementation(async (_name, write) => ({
      error: write.p_status === 'abandoned' ? new Error('save failed') : null,
    }));
    setGame(ROOM, gs);
    for (const player of gs.players) _startReconnectWindow(gs, player);

    await jest.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);
    expect(gs.status).toBe('active');
    expect(getGame(ROOM)).toBeUndefined();
  });

  it('waits for the final reconnect window instead of abandoning on the first expiry', async () => {
    const gs = makeGame();

    await persistGameState(gs, { rpc: mockRpc });
    setGame(ROOM, gs);

    _startReconnectWindow(gs, gs.players[0]);
    jest.advanceTimersByTime(10_000);

    for (const player of gs.players.slice(1)) {
      _startReconnectWindow(gs, player);
    }

    jest.advanceTimersByTime(RECONNECT_WINDOW_MS - 10_000);
    await Promise.resolve();

    expect(getGame(ROOM)).toBeDefined();
  });

  describe('staggered expiry of every seat', () => {
    const STAGGER_MS = 100;

    function makeMockWs() {
      const messages = [];
      return {
        readyState: 1,
        messages,
        send: jest.fn((frame) => messages.push(JSON.parse(frame))),
        close: jest.fn(function close() { this.readyState = 3; }),
      };
    }

    const abandonedSaves = () => mockRpc.mock.calls.filter(([, write]) => write?.p_status === 'abandoned');

    async function staggerDisconnects() {
      const gs = makeGame();
      await persistGameState(gs, { rpc: mockRpc });
      setGame(ROOM, gs);
      for (const player of gs.players) {
        _startReconnectWindow(gs, player);
        jest.advanceTimersByTime(STAGGER_MS);
      }
      // Only p1's window has expired; it returns to the reclaim queue like a late reconnect.
      await jest.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS - STAGGER_MS * gs.players.length);
      return gs;
    }

    function lateReturn(playerId) {
      const ws = makeMockWs();
      addToReclaimQueue(ROOM, playerId);
      registerConnection(ROOM, playerId, ws);
      return ws;
    }

    it('keeps the room for a player who returned before the final expiry', async () => {
      const gs = await staggerDisconnects();
      expect(gs.players[0].botReplacedAt).toBeDefined();
      const ws = lateReturn('p1');

      await jest.advanceTimersByTimeAsync(STAGGER_MS * gs.players.length);

      expect(getGame(ROOM)).toBe(gs);
      expect(gs.status).toBe('active');
      expect(ws.messages.some((m) => m.type === 'room_dissolved')).toBe(false);
      expect(abandonedSaves()).toHaveLength(0);
    });

    it('keeps the room when a second socket supersedes the returning player', async () => {
      const gs = await staggerDisconnects();
      const first = lateReturn('p1');
      const second = makeMockWs();
      registerConnection(ROOM, 'p1', second);

      await jest.advanceTimersByTimeAsync(STAGGER_MS * gs.players.length);

      expect(first.close).toHaveBeenCalledWith(4006, expect.any(String));
      expect(getGame(ROOM)).toBe(gs);
      expect(second.messages.some((m) => m.type === 'room_dissolved')).toBe(false);
    });

    it('still closes when a queued player has no open socket', async () => {
      await staggerDisconnects();
      addToReclaimQueue(ROOM, 'p1');

      await jest.advanceTimersByTimeAsync(STAGGER_MS * 6);

      expect(getGame(ROOM)).toBeUndefined();
      expect(abandonedSaves()).toHaveLength(1);
    });

    it('closes an empty room exactly once', async () => {
      await staggerDisconnects();

      await jest.advanceTimersByTimeAsync(STAGGER_MS * 6);

      expect(getGame(ROOM)).toBeUndefined();
      expect(abandonedSaves()).toHaveLength(1);
    });
  });
});

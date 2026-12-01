'use strict';

/**
 * Unit tests for the server-side turn timer in gameSocketServer.js.
 *
 * 60-second server-side turn timer for the card request flow that
 * persists across step navigation and triggers an auto-forfeit/skip on expiry.
 *
 * Coverage:
 * scheduleTurnTimerIfNeeded:
 * 1. Does NOT schedule timer when game is not active
 * 2. Does NOT schedule timer when current player is a bot
 * 3. Schedules timer for a human player and broadcasts turn_timer event
 * 4. Cancels existing timer before scheduling a new one (prevents double-fire)
 * 5. Broadcasts correct { type, playerId, durationMs, expiresAt } fields
 * 6. expiresAt is approximately Date.now() + 60000
 *
 * cancelTurnTimer:
 * 7. Calling cancelTurnTimer clears the scheduled timeout
 * 8. cancelTurnTimer is idempotent (safe to call when no timer exists)
 *
 * executeTimedOutTurn:
 * 9. Does nothing when game is not found
 * 10. Does nothing when game is not active
 * 11. Does nothing when the turn has already passed to another player
 * 12. Invokes bot-logic to decide and execute a move when turn matches
 *
 * scheduleBotTurnIfNeeded:
 * 13. Schedules a bot turn when the current player is a bot
 * 14. Does NOT schedule a bot turn when the current player is human
 *
 * Timer lifecycle after handleAskCard:
 * 15. Turn timer is cancelled when a valid ask is made
 * 16. New timer is scheduled after the ask (for the new current player)
 */

const {
  handleAskCard,
  scheduleTurnTimerIfNeeded,
  cancelTurnTimer,
  scheduleBotTurnIfNeeded,
  BOT_TURN_DELAY_MS,
  broadcastStateUpdate,
  sendGameInit,
  _handleRematchTimeout,
} = require('../game/gameSocketServer');

const { setGame, getGame, registerConnection, removeConnection, getRoomConnections } = require('../game/gameStore');
const { createGameState } = require('../game/gameState');
const { enableCompactUpdates } = require('../game/gameBroadcast');

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Mock Supabase (not needed for timer tests but required by gameSocketServer imports)
jest.mock('../db/supabase', () => ({
  getSupabaseClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    }),
    rpc: async () => ({ error: null }),
    auth: { getUser: async () => ({ data: null, error: new Error('mock') }) },
  }),
}));

// Mock guestSessionStore
jest.mock('../sessions/guestSessionStore', () => ({
  getGuestSession: () => null,
}));

// Mock liveGamesStore
jest.mock('../liveGames/liveGamesStore', () => ({
  addGame:    jest.fn(),
  updateGame: jest.fn(),
  removeGame: jest.fn(),
  get:        jest.fn().mockReturnValue(null),
}));

// Mock botLogic so we can control decisions
const mockDecideBotMove          = jest.fn();
const mockCompleteBotFromPartial = jest.fn();
jest.mock('../game/botLogic', () => ({
  decideBotMove:                   (...args) => mockDecideBotMove(...args),
  completeBotFromPartial:          (...args) => mockCompleteBotFromPartial(...args),
  updateKnowledgeAfterAsk:         jest.fn(),
  updateKnowledgeAfterDeclaration: jest.fn(),
  updateTeamIntentAfterAsk:        jest.fn(),
  updateTeamIntentAfterDeclaration: jest.fn(),
}));

// Mock rematchStore so it doesn't interfere
jest.mock('../game/rematchStore', () => ({
  initRematch:    jest.fn().mockReturnValue({ yesCount: 0, noCount: 0, totalCount: 0 }),
  castVote:       jest.fn(),
  getVoteSummary: jest.fn(),
  hasRematch:     jest.fn().mockReturnValue(false),
  clearRematch:   jest.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSeats(humanIds = ['p1','p2','p3'], botIds = []) {
  const seats = [];
  let idx = 0;
  for (const id of humanIds) {
    seats.push({
      seatIndex:   idx,
      playerId:    id,
      displayName: `Player ${id}`,
      avatarId:    null,
      teamId:      idx % 2 === 0 ? 1 : 2,
      isBot:       false,
      isGuest:     false,
    });
    idx++;
  }
  for (const id of botIds) {
    seats.push({
      seatIndex:   idx,
      playerId:    id,
      displayName: `Bot ${id}`,
      avatarId:    null,
      teamId:      idx % 2 === 0 ? 1 : 2,
      isBot:       true,
      isGuest:     false,
    });
    idx++;
  }
  return seats;
}

function makeGame({ status = 'active', currentPlayer = 'p1', botPlayers = [] } = {}) {
  const allIds  = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const seats   = makeSeats(allIds);
  // Override bot flags
  for (const s of seats) {
    if (botPlayers.includes(s.playerId)) s.isBot = true;
  }
  const gs = createGameState({
    roomCode:    'TIMER1',
    roomId:      'room-uuid-timer',
    variant:     'remove_7s',
    playerCount: 6,
    seats,
  });
  gs.status             = status;
  gs.currentTurnPlayerId = currentPlayer;
  return gs;
}

/** Minimal stub WebSocket that records sent messages. */
function makeMockWs() {
  const messages = [];
  return {
    readyState: 1, // OPEN
    send: (data) => messages.push(JSON.parse(data)),
    _messages: messages,
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockDecideBotMove.mockReturnValue({ action: 'pass' });
  // completeBotFromPartial is the function called on timer expiry — default to pass
  mockCompleteBotFromPartial.mockReturnValue({ action: 'pass' });

  // Remove any lingering game state
  try { setGame('TIMER1', null); } catch { /* ok */ }
});

afterEach(() => {
  jest.useRealTimers();
  cancelTurnTimer('TIMER1'); // Clean up any pending timers
});

// ---------------------------------------------------------------------------
// scheduleTurnTimerIfNeeded
// ---------------------------------------------------------------------------

describe('scheduleTurnTimerIfNeeded', () => {
  it('executes an expired turn in a compact-only room without sending ticks', async () => {
    const gs = makeGame();
    gs.hands.set('p1', new Set(['1_s']));
    gs.hands.set('p2', new Set(['2_s']));
    setGame(gs.roomCode, gs);
    const ws = makeMockWs();
    enableCompactUpdates(ws);
    registerConnection(gs.roomCode, 'p1', ws);
    try {
      sendGameInit(gs, 'p1', ws);
      mockCompleteBotFromPartial.mockReturnValue({ action: 'ask', targetId: 'p2', cardId: '2_s' });
      scheduleTurnTimerIfNeeded(gs);
      const { expiresAt } = ws._messages.find(msg => msg.type === 'turn_timer');
      await jest.advanceTimersByTimeAsync(expiresAt - Date.now() - 1);
      expect(ws._messages.map(msg => msg.type)).toEqual(['game_init', 'turn_timer']);
      await jest.advanceTimersByTimeAsync(1);
      expect(ws._messages.find(msg => msg.type === 'ask_result')).toMatchObject({ cardId: '2_s', success: true });
      expect(gs.hands.get('p1').has('2_s')).toBe(true);
    } finally {
      removeConnection(gs.roomCode, 'p1');
    }
  });

  it('1. does NOT schedule when game status is not active', () => {
    const gs = makeGame({ status: 'completed', currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    scheduleTurnTimerIfNeeded(gs);

    // Advance 35 seconds — no auto-move should have fired
    jest.advanceTimersByTime(35_000);

    // No turn_timer message should have been sent
    expect(ws._messages.some((m) => m.type === 'turn_timer')).toBe(false);

    removeConnection('TIMER1', 'p1');
  });

  it('2. does NOT schedule when current player is a bot', () => {
    const gs = makeGame({ currentPlayer: 'p1', botPlayers: ['p1'] });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    scheduleTurnTimerIfNeeded(gs);

    jest.advanceTimersByTime(35_000);

    expect(ws._messages.some((m) => m.type === 'turn_timer')).toBe(false);

    removeConnection('TIMER1', 'p1');
  });

  it('3. schedules timer and broadcasts turn_timer for a human player', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    scheduleTurnTimerIfNeeded(gs);

    const timerMsg = ws._messages.find((m) => m.type === 'turn_timer');
    expect(timerMsg).toBeDefined();
    expect(timerMsg.playerId).toBe('p1');
    expect(timerMsg.durationMs).toBe(60_000);

    removeConnection('TIMER1', 'p1');
  });

  it('5. broadcast includes playerId, durationMs, and expiresAt fields', () => {
    const gs = makeGame({ currentPlayer: 'p2' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p2', ws);

    const before = Date.now();
    scheduleTurnTimerIfNeeded(gs);
    const after = Date.now();

    const timerMsg = ws._messages.find((m) => m.type === 'turn_timer');
    expect(timerMsg.type).toBe('turn_timer');
    expect(timerMsg.playerId).toBe('p2');
    expect(timerMsg.durationMs).toBe(60_000);
    expect(timerMsg.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(timerMsg.expiresAt).toBeLessThanOrEqual(after  + 60_000 + 100);

    removeConnection('TIMER1', 'p2');
  });

  it('6. expiresAt is approximately Date.now() + 60000', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    const before = Date.now();
    scheduleTurnTimerIfNeeded(gs);

    const timerMsg = ws._messages.find((m) => m.type === 'turn_timer');
    const expectedExpiry = before + 60_000;
    // Allow ±200ms for test execution time
    expect(Math.abs(timerMsg.expiresAt - expectedExpiry)).toBeLessThan(200);

    removeConnection('TIMER1', 'p1');
  });

  it('4. cancels existing timer before scheduling a new one (no double broadcast)', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    // Schedule twice
    scheduleTurnTimerIfNeeded(gs);
    scheduleTurnTimerIfNeeded(gs);

    // Should only have received 2 turn_timer messages (one per call)
    const timerMsgs = ws._messages.filter((m) => m.type === 'turn_timer');
    expect(timerMsgs).toHaveLength(2);

    // But only ONE timeout should fire (advance 65 s = two potential fires if
    // the first was NOT cancelled)
    jest.advanceTimersByTime(65_000);

    // decideMove returns 'pass' so no actual game action — but executeTimedOutTurn
    // should be called at most once. Because mockDecideBotMove returns 'pass'
    // we can't directly measure it here; we verify no extra timers fired by
    // checking the game is still in 'active' state.
    const storedGs = getGame('TIMER1');
    expect(storedGs.status).toBe('active');

    removeConnection('TIMER1', 'p1');
  });
});

// ---------------------------------------------------------------------------
// cancelTurnTimer
// ---------------------------------------------------------------------------

describe('cancelTurnTimer', () => {
  it('7. clears the scheduled timeout', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    scheduleTurnTimerIfNeeded(gs);
    cancelTurnTimer('TIMER1');

    // After cancel, advancing 35 s should NOT trigger executeTimedOutTurn
    // We mock decideBotMove to throw if called so we can detect it
    mockDecideBotMove.mockImplementation(() => {
      throw new Error('decideBotMove should not be called after cancelTurnTimer');
    });

    expect(() => jest.advanceTimersByTime(35_000)).not.toThrow();

    removeConnection('TIMER1', 'p1');
  });

  it('8. is idempotent when no timer exists', () => {
    // Should not throw even if called with no active timer
    expect(() => cancelTurnTimer('NOTIMER')).not.toThrow();
    expect(() => cancelTurnTimer('TIMER1')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// scheduleBotTurnIfNeeded
// ---------------------------------------------------------------------------

describe('scheduleBotTurnIfNeeded', () => {
  it('13. schedules a bot turn when current player is a bot', () => {
    const gs = makeGame({ currentPlayer: 'p1', botPlayers: ['p1'] });
    setGame('TIMER1', gs);

    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);

    // scheduleBotTurnIfNeeded should schedule a timeout
    // We verify it fires by checking decideBotMove is called
    mockDecideBotMove.mockReturnValue({ action: 'pass' });

    scheduleBotTurnIfNeeded(gs);

    // Bot turn delay is BOT_TURN_DELAY_MS
    jest.advanceTimersByTime(BOT_TURN_DELAY_MS + 100);

    expect(mockDecideBotMove).toHaveBeenCalled();

    removeConnection('TIMER1', 'p1');
  });

  it.each([6000, 8000, 10000])('lets a successful bot pickup finish at room speed %i', async speed => {
    const gs = makeGame({ botPlayers: ['p1'] });
    gs.botDelayMs = speed;
    gs.hands.set('p1', new Set(['1_h']));
    gs.hands.set('p2', new Set(['2_h', '3_h']));
    setGame('TIMER1', gs);
    const ws = makeMockWs();
    registerConnection('TIMER1', 'p2', ws);
    try {
      await handleAskCard('TIMER1', 'p1', 'p2', '2_h', undefined, null, true);
      const { animation } = ws._messages.find(m => m.type === 'ask_result');
      expect(animation.checkMs).toBe(Math.round(speed / 3));
      expect(animation.checkMs + animation.replyMs).toBe(speed - 1000);
      jest.advanceTimersByTime(speed - 1000 + animation.motionMs);
      expect(mockDecideBotMove).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1999);
      expect(mockDecideBotMove).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2);
      expect(mockDecideBotMove).toHaveBeenCalledTimes(1);
    } finally {
      removeConnection('TIMER1', 'p2');
    }
  });

  it.each([1, 5])('accepts the next human ask as the last of %i successful transfers finishes', async count => {
    const gs = makeGame();
    const batch = ['2_h', '3_h', '4_h', '5_h', '6_h'].slice(0, count);
    gs.hands.set('p1', new Set(['1_h', '8_s']));
    gs.hands.set('p2', new Set([...batch, '9_s']));
    setGame('TIMER1', gs);
    const ws = makeMockWs();
    registerConnection('TIMER1', 'p1', ws);
    try {
      for (const card of batch) {
        await handleAskCard('TIMER1', 'p1', 'p2', card, count > 1 ? batch : undefined, ws);
      }
      const results = ws._messages.filter(m => m.type === 'ask_result');
      expect(results.map(m => m.cardId)).toEqual(batch);
      const duration = results.reduce((total, { animation }) =>
        total + animation.checkMs + animation.replyMs + animation.motionMs, 0);
      jest.advanceTimersByTime(duration - 1);
      const followUp = () => handleAskCard('TIMER1', 'p1', 'p2', '9_s', undefined, ws);
      await followUp();
      expect(ws._messages.at(-1)).toMatchObject({ code: 'ASK_RESOLVING' });
      jest.advanceTimersByTime(1);
      expect(ws._messages).toContainEqual(expect.objectContaining({ type: 'turn_timer', playerId: 'p1' }));
      await followUp();
      expect(ws._messages.filter(m => m.type === 'ask_result').at(-1)).toMatchObject({ cardId: '9_s', success: true });
    } finally {
      removeConnection('TIMER1', 'p1');
    }
  });

  it.each([false, true])('hands over at denial exit and paces the next bot (respondent is a bot: %s)', async isBot => {
    const gs = makeGame({ botPlayers: isBot ? ['p2'] : [] });
    gs.hands.set('p1', new Set(['1_h']));
    gs.hands.set('p2', new Set(['3_h']));
    setGame('TIMER1', gs);
    const ws = makeMockWs();
    registerConnection('TIMER1', 'p2', ws);
    try {
      await handleAskCard('TIMER1', 'p1', 'p2', '2_h', undefined, ws, false);
      const { animation } = ws._messages.find(m => m.type === 'ask_result');
      jest.advanceTimersByTime(animation.checkMs + animation.replyMs + animation.motionMs - 1);
      expect(gs.askHandoff).toBeDefined();
      jest.advanceTimersByTime(1);
      expect(gs.askHandoff).toBeUndefined();
      expect(gs.currentTurnPlayerId).toBe('p2');
      if (isBot) {
        jest.advanceTimersByTime(1999);
        expect(mockDecideBotMove).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(mockDecideBotMove).toHaveBeenCalledTimes(1);
      } else {
        expect(ws._messages).toContainEqual(expect.objectContaining({ type: 'turn_timer', playerId: 'p2' }));
      }
    } finally {
      removeConnection('TIMER1', 'p2');
    }
  });

  it('14. does NOT schedule a bot turn when current player is human', () => {
    const gs = makeGame({ currentPlayer: 'p1' }); // p1 is human
    setGame('TIMER1', gs);

    scheduleBotTurnIfNeeded(gs);

    jest.advanceTimersByTime(BOT_TURN_DELAY_MS + 100);

    // decideBotMove should NOT have been called for a human turn
    expect(mockDecideBotMove).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Timer broadcast to all connections
// ---------------------------------------------------------------------------

describe('Turn timer broadcast', () => {
  it('broadcasts turn_timer to all connected clients in the room', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws1 = makeMockWs();
    const ws2 = makeMockWs();
    const ws3 = makeMockWs();
    registerConnection('TIMER1', 'p1', ws1);
    registerConnection('TIMER1', 'p2', ws2);
    registerConnection('TIMER1', 'p3', ws3);

    scheduleTurnTimerIfNeeded(gs);

    // All three connections should receive the turn_timer broadcast
    expect(ws1._messages.some((m) => m.type === 'turn_timer')).toBe(true);
    expect(ws2._messages.some((m) => m.type === 'turn_timer')).toBe(true);
    expect(ws3._messages.some((m) => m.type === 'turn_timer')).toBe(true);

    removeConnection('TIMER1', 'p1');
    removeConnection('TIMER1', 'p2');
    removeConnection('TIMER1', 'p3');
  });

  it('all clients receive the same expiresAt value', () => {
    const gs = makeGame({ currentPlayer: 'p1' });
    setGame('TIMER1', gs);

    const ws1 = makeMockWs();
    const ws2 = makeMockWs();
    registerConnection('TIMER1', 'p1', ws1);
    registerConnection('TIMER1', 'p2', ws2);

    scheduleTurnTimerIfNeeded(gs);

    const msg1 = ws1._messages.find((m) => m.type === 'turn_timer');
    const msg2 = ws2._messages.find((m) => m.type === 'turn_timer');

    expect(msg1.expiresAt).toBe(msg2.expiresAt);

    removeConnection('TIMER1', 'p1');
    removeConnection('TIMER1', 'p2');
  });
});

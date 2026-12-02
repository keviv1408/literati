'use strict';

jest.useFakeTimers();

jest.mock('../db/supabase', () => ({
  getSupabaseClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    }),
    rpc: () => Promise.resolve({ data: null, error: null }),
    auth: { getUser: async () => ({ data: null, error: new Error('mock') }) },
  }),
}));

jest.mock('../sessions/guestSessionStore', () => ({ getGuestSession: () => null }));


const { registerConnection, _clearAll } = require('../game/gameStore');
const { recoverGame, cancelBotTimer, cancelTurnTimer, _clearAllSeatHolds, _clearAllReconnectWindows, SEAT_HOLD_MS } = require('../game/gameSocketServer');

describe('recoverGame', () => {
  afterEach(() => {
    cancelBotTimer('RECOVR');
    cancelTurnTimer('RECOVR');
    _clearAllSeatHolds();
    _clearAllReconnectWindows();
    _clearAll();
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  it('resumes bot timers for recovered active games', () => {
    const snapshot = {
      variant: 'remove_7s',
      playerCount: 6,
      status: 'active',
      currentTurnPlayerId: 'bot-1',
      players: [
        { playerId: 'bot-1', displayName: 'Bot 1', teamId: 1, seatIndex: 0, isBot: true, isGuest: false },
        { playerId: 'p2', displayName: 'P2', teamId: 1, seatIndex: 2, isBot: false, isGuest: false },
        { playerId: 'p3', displayName: 'P3', teamId: 1, seatIndex: 4, isBot: false, isGuest: false },
        { playerId: 'p4', displayName: 'P4', teamId: 2, seatIndex: 1, isBot: false, isGuest: false },
        { playerId: 'p5', displayName: 'P5', teamId: 2, seatIndex: 3, isBot: false, isGuest: false },
        { playerId: 'p6', displayName: 'P6', teamId: 2, seatIndex: 5, isBot: false, isGuest: false },
      ],
      hands: {
        'bot-1': ['1_s'],
        p2: ['2_s'],
        p3: ['3_s'],
        p4: ['4_s'],
        p5: ['5_s'],
        p6: ['6_s'],
      },
      declaredSuits: {},
      scores: { team1: 1, team2: 0 },
      lastMove: 'Recovered game',
      winner: null,
      tiebreakerWinner: null,
      moveHistory: [],
      eliminatedPlayerIds: [],
      turnRecipients: {},
    };

    const gs = recoverGame('RECOVR', 'room-id', snapshot);

    expect(jest.getTimerCount()).toBeGreaterThan(0);
    cancelBotTimer('RECOVR');
    registerConnection('RECOVR', 'p2', { readyState: 1, send: jest.fn() });
    jest.advanceTimersByTime(SEAT_HOLD_MS - 1);
    expect(gs.players.filter(player => player.isBot)).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(gs.players.filter(player => !player.isBot).map(player => player.playerId)).toEqual(['p2']);
    expect([...gs.hands.get('p3')]).toEqual(['3_s']);
  });
});

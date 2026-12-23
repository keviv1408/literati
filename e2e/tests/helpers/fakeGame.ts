import type { Page, WebSocketRoute } from '@playwright/test';
import { seedAnswer } from './safety';

interface FakeGame {
  hand?: string[];
  language?: string;
  playerCount?: 6 | 8;
  state?: Record<string, unknown>;
  /** Extra messages a declaration sends after its result. */
  afterDeclare?: (action: { halfSuitId: string }) => object[];
}

/** Seats Vivek at a table with no backend, and returns a way to send more server messages. */
export async function openFakeGame(page: Page, { hand = ['1_s', '3_h', '5_d', '6_c'], language, playerCount = 6, state, afterDeclare }: FakeGame = {}) {
  let live: WebSocketRoute;
  await seedAnswer(page.context());
  await page.addInitScript(savedLanguage => {
    if (savedLanguage) localStorage.setItem('literati_language', savedLanguage);
    localStorage.setItem('literati_guest_session', JSON.stringify({
      type: 'guest', displayName: 'Vivek', sessionId: 'declaration-player', createdAt: Date.now(),
    }));
    localStorage.setItem('literati_backend_token', JSON.stringify({
      token: 'declaration-test', displayName: 'Vivek', recoveryKey: 'declaration-player', expiresAt: Date.now() + 86_400_000,
    }));
  }, language);
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/rooms/DRAG01') return route.fulfill({ json: { room: {
      id: 'declaration-room', code: 'DRAG01', invite_code: '0123456789abcdef', host_user_id: null,
      player_count: playerCount, card_removal_variant: 'remove_7s', status: 'in_progress',
    } } });
    if (path === '/api/auth/me') return route.fulfill({ json: {
      isGuest: true, sessionId: 'player-0', displayName: 'Vivek', avatarId: 'avatar-4',
    } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/game\//, socket => {
    live = socket;
    socket.onMessage(message => {
      const action = JSON.parse(String(message));
      if (action.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
      if (action.type === 'declare_suit') {
        const result = {
          declarerId: 'player-0', halfSuitId: action.halfSuitId, assignment: action.assignment,
          winningTeam: 2, lastMove: 'Vivek declared Low Spades — incorrect! Team 2 scores',
        };
        const actualHolders = {
          '1_s': 'player-0', '2_s': 'player-2', '3_s': 'player-5',
          '4_s': 'player-1', '5_s': 'player-1', '6_s': 'player-3',
        };
        socket.send(JSON.stringify({ type: 'declaration_result', ...result, correct: false, newTurnPlayerId: 'player-1' }));
        socket.send(JSON.stringify({ type: 'declarationFailed', ...result, actualHolders,
          wrongAssignmentDiffs: Object.entries(actualHolders)
            .filter(([card, holder]) => action.assignment[card] !== holder)
            .map(([card, actualPlayerId]) => ({ card, actualPlayerId, claimedPlayerId: action.assignment[card] })),
        }));
        for (const extra of afterDeclare?.(action) ?? []) socket.send(JSON.stringify(extra));
      }
    });
    socket.send(JSON.stringify({
      type: 'game_init', myPlayerId: 'player-0', myHand: hand,
      players: ['Vivek', 'Ziggy', 'Pebble', 'Echo', 'Tango', 'Vega', 'Mochi', 'Jinx'].slice(0, playerCount).map((displayName, seatIndex) => ({
        playerId: `player-${seatIndex}`, displayName, avatarId: `avatar-${[4, 10, 6, 5, 2, 9, 1, 3][seatIndex]}`,
        teamId: seatIndex % 2 + 1, seatIndex, cardCount: seatIndex === 4 ? 0 : 4, isBot: seatIndex !== 0, isGuest: true,
      })),
      gameState: { status: 'active', currentTurnPlayerId: 'player-0', scores: { team1: 0, team2: 0 },
        lastMove: null, winner: null, tiebreakerWinner: null, declaredSuits: [], ...state },
      variant: 'remove_7s', playerCount,
    }));
  });
  await page.goto('/game/DRAG01');
  await page.getByTestId('ask-declare-toggle').waitFor();
  return (message: object) => live.send(JSON.stringify(message));
}

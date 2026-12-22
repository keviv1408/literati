/**
 * @jest-environment jsdom
 */

import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import GamePage from '@/app/game/[room-id]/page';

const mockGetRoomByCode = jest.fn();
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/api', () => ({
  getRoomByCode: (...args: unknown[]) => mockGetRoomByCode(...args),
  getGuestBearerToken: jest.fn().mockResolvedValue('mock-bearer-token'),
  ApiError: class ApiError extends Error {},
  API_URL: 'http://localhost:3001',
}));
jest.mock('@/lib/backendSession', () => ({ getCachedToken: () => 'cached-token' }));
jest.mock('@/lib/kickedRooms', () => ({ isKickedFromRoom: () => false }));
const mockGuestSession = { displayName: 'Me', sessionId: 'guest-123' };
jest.mock('@/contexts/GuestContext', () => ({ useGuest: () => ({ guestSession: mockGuestSession }) }));

let socket: MockWebSocket;
class MockWebSocket {
  static OPEN = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readyState = 0;
  send = jest.fn<void, [string]>();
  close() { this.readyState = 3; }
  constructor(public url: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    socket = this;
  }
}
const originalWebSocket = global.WebSocket;
beforeAll(() => { global.WebSocket = MockWebSocket as unknown as typeof WebSocket; });
afterAll(() => { global.WebSocket = originalWebSocket; });

const ME = 'player-me';

function _player(playerId: string, displayName: string, teamId: 1 | 2, seatIndex: number, cardCount = 5) {
  return { playerId, displayName, avatarId: null, teamId, seatIndex, cardCount, isBot: false, isGuest: true, isCurrentTurn: false };
}

function _receive(message: Record<string, unknown>) {
  act(() => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent));
}

/** Opens the page on a live turn and drops the frames sent while connecting. */
async function _openGame(currentTurnPlayerId = ME) {
  mockGetRoomByCode.mockResolvedValue({
    room: { id: 'room-1', code: 'ABC123', player_count: 6, card_removal_variant: 'remove_7s', status: 'in_progress' },
  });
  const params = Promise.resolve({ 'room-id': 'ABC123' });
  await act(async () => { render(<GamePage params={params} />); });
  await screen.findByTestId('game-view');
  act(() => {
    socket.readyState = 1;
    socket.onopen?.();
  });
  _receive({
    type: 'game_init',
    myPlayerId: ME,
    myHand: ['1_s', '3_h', '5_d', '6_c', '9_s'],
    players: [
      _player(ME, 'Me', 1, 0), _player('p4', 'Carol', 2, 1), _player('p2', 'Alice', 1, 2),
      _player('p5', 'Dave', 2, 3, 0), _player('p3', 'Bob', 1, 4), _player('p6', 'Eve', 2, 5, 7),
    ],
    gameState: {
      status: 'active', currentTurnPlayerId, scores: { team1: 0, team2: 0 },
      lastMove: null, winner: null, tiebreakerWinner: null, declaredSuits: [], moveCount: 4,
    },
    variant: 'remove_7s',
    playerCount: 6,
  });
  await screen.findByTestId('card-hand');
  socket.send.mockClear();
}

const _sent = () => socket.send.mock.calls.map(([frame]) => JSON.parse(frame));
const _asks = () => _sent().filter(frame => frame.type === 'ask_card');
const _seat = (playerId: string) => document.querySelector<HTMLElement>(`[data-testid="game-player-seat"][data-player-id="${playerId}"]`)!;

function _pick(...cards: string[]) {
  fireEvent.click(screen.getByRole('button', { name: 'Low Hearts' }));
  for (const card of cards) fireEvent.click(screen.getByTestId(`inline-ask-card-${card}`));
}

describe('asking for a card', () => {
  it('sends only the private draft until an opponent is tapped, then asks once', async () => {
    await _openGame();
    _pick('1_h', '2_h', '2_h');
    const draft = { type: 'partial_selection', flow: 'ask', halfSuitId: 'low_h', moveCount: 4 };
    expect(_sent()).toEqual([
      draft, { ...draft, cardId: '1_h' }, { ...draft, cardId: '2_h' }, { ...draft, cardId: '1_h' },
    ]);

    const carol = _seat('p4');
    fireEvent.click(carol);
    fireEvent.click(carol);
    expect(_asks()).toEqual([{ type: 'ask_card', targetPlayerId: 'p4', cardId: '1_h' }]);
  });

  it('offers only opponents who hold cards, and a tap on anyone else asks nobody', async () => {
    await _openGame();
    expect(document.querySelector('[data-ask-targetable]')).toBeNull();
    for (const playerId of ['p2', 'p5', ME]) {
      _pick('1_h');
      const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-ask-targetable="true"]'), seat => seat.dataset.playerId);
      expect(targets.sort()).toEqual(['p4', 'p6']);
      fireEvent.click(_seat(playerId));
      expect(screen.queryByTestId('inline-ask-tray')).toBeNull();
    }
    expect(_asks()).toEqual([]);
  });

  it('shows how many cards the other players hold and none of their faces', async () => {
    await _openGame();
    _pick('1_h');
    const face = { name: / of (Spades|Hearts|Diamonds|Clubs)/ };
    expect(within(screen.getByTestId('inline-ask-tray')).getAllByRole('img', face)).toHaveLength(6);
    for (const [playerId, count] of [['p2', '5'], ['p3', '5'], ['p4', '5'], ['p5', '0'], ['p6', '7']]) {
      const seat = _seat(playerId);
      expect(within(seat).getByTestId('card-count-badge')).toHaveTextContent(count);
      expect(within(seat).queryAllByRole('img', { ...face, hidden: true })).toEqual([]);
    }
  });
});

it('declares by tap: a second tap drops the card, and only teammates have seats for it', async () => {
  await _openGame();
  fireEvent.click(screen.getByTestId('toggle-declare'));
  fireEvent.click(screen.getByRole('button', { name: 'Low Spades' }));
  const seats = screen.getAllByTestId('declare-drop-seat').map(seat => seat.dataset.playerId);
  expect(seats.sort()).toEqual(['p2', 'p3', ME]);

  const card = within(screen.getByTestId('inline-declare-tray')).getByRole('button', { name: /2♠/ });
  const assign = { name: 'Assign selected card to Alice' };
  fireEvent.click(card);
  expect(card).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', assign)).toBeInTheDocument();
  fireEvent.click(card);
  expect(card).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('button', assign)).toBeNull();
});

describe('the turn clock', () => {
  const _startClock = (playerId: string) => _receive({ type: 'turn_timer', playerId, durationMs: 30_000, expiresAt: Date.now() + 20_000 });

  it('stays on screen while the ask tray is open', async () => {
    await _openGame();
    _startClock(ME);
    _pick('1_h');
    expect(screen.getByTestId('inline-ask-tray')).toBeInTheDocument();
    expect(screen.getByTestId('countdown-timer-label')).toHaveTextContent('Your turn');
    expect(screen.getByTestId('countdown-timer-seconds')).toHaveTextContent('20s');
  });

  it('does not call another player’s clock your turn', async () => {
    await _openGame('p4');
    _startClock('p4');
    expect(screen.getByTestId('countdown-timer-label')).toHaveTextContent('Turn timer');
  });
});

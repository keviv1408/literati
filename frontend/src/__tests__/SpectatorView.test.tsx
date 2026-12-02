/**
 * @jest-environment jsdom
 *
 * Tests for SpectatorView — (spectator view component).
 *
 * Coverage:
 * • Connecting state shows spinner, not the main game table.
 * • Error/disconnected state shows "Connection Lost" message.
 * • Connected state renders spectator-view + spectator-banner (read-only marker).
 * • Turn indicator shows whose turn it is.
 * • Last move text is rendered when present.
 * • Score display shows team scores.
 * • Both team rows are rendered.
 * • Spectator footer shows the read-only note.
 * • Declared suit badges are rendered when suits are declared.
 * • No ask/declare controls are rendered (read-only enforcement).
 * • Room code is shown in the header.
 */

import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { selectLanguage } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';

// ---------------------------------------------------------------------------
// Mock CircularGameTable — avoids VoiceProvider dependency and keeps
// spectator-view tests focused on SpectatorView behaviour.
// Exposes spectator-player-button-{id} for god-mode click tests,
// and mock-player-seat for seat-count assertions.
// ---------------------------------------------------------------------------
jest.mock('@/components/CircularGameTable', () => ({
  __esModule: true,
  default: ({
    players,
    onDirectSeatClick,
    children,
  }: {
    players: { playerId: string; displayName: string }[];
    onDirectSeatClick?: (playerId: string) => void;
    children?: React.ReactNode;
  }) => (
    <div data-testid="mock-circular-game-table">
      {players.map((p) => (
        <button
          key={p.playerId}
          data-testid={`spectator-player-button-${p.playerId}`}
          onClick={() => onDirectSeatClick?.(p.playerId)}
        >
          <div data-testid="mock-player-seat" data-player-id={p.playerId}>
            {p.displayName}
          </div>
        </button>
      ))}
      <div data-testid="game-table-center">{children}</div>
    </div>
  ),
}));

jest.mock('@/components/CardHand', () => ({
  __esModule: true,
  default: ({ hand }: { hand: string[] }) => (
    <div data-testid="mock-spectator-hand">{hand.join(',')}</div>
  ),
}));

// ---------------------------------------------------------------------------
// Import component under test after mocks are set up
// ---------------------------------------------------------------------------
import SpectatorView from '@/components/SpectatorView';
import type { SpectatorViewProps } from '@/components/SpectatorView';
import type { GamePlayer, PublicGameState, SpectatorHands, SpectatorMoveEntry } from '@/types/game';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePlayer(
  playerId: string,
  displayName: string,
  teamId: 1 | 2,
  seatIndex: number,
): GamePlayer {
  return {
    playerId,
    displayName,
    teamId,
    seatIndex,
    cardCount: 8,
    isBot: false,
    isGuest: false,
    isCurrentTurn: false,
    avatarId: null,
  };
}

function makeGameState(overrides: Partial<PublicGameState> = {}): PublicGameState {
  return {
    status: 'active',
    currentTurnPlayerId: 'p1',
    scores: { team1: 2, team2: 1 },
    lastMove: null,
    winner: null,
    tiebreakerWinner: null,
    declaredSuits: [],
    ...overrides,
  };
}

const SIX_PLAYERS: GamePlayer[] = [
  makePlayer('p1', 'Alice', 1, 0),
  makePlayer('p2', 'Bob', 2, 1),
  makePlayer('p3', 'Carol', 1, 2),
  makePlayer('p4', 'Dave', 2, 3),
  makePlayer('p5', 'Eve', 1, 4),
  makePlayer('p6', 'Frank', 2, 5),
];

const SPECTATOR_HANDS: SpectatorHands = {
  p1: ['1_s', '3_s', '5_h'],
  p2: ['1_h', '2_h'],
  p3: ['4_d'],
  p4: ['6_c'],
  p5: ['8_s'],
  p6: ['10_h'],
};

const SPECTATOR_MOVE_HISTORY: SpectatorMoveEntry[] = [
  { type: 'ask', ts: 1, message: 'Alice asked Bob for A♠ — got it' },
  { type: 'declaration', ts: 2, message: 'Carol declared Low Hearts — correct! Team 1 scores' },
];

function buildProps(
  overrides: Partial<SpectatorViewProps> = {},
): SpectatorViewProps {
  return {
    muted: false,
    onToggleMute: jest.fn(),
    wsStatus: 'connected',
    players: SIX_PLAYERS,
    spectatorHands: SPECTATOR_HANDS,
    spectatorMoveHistory: SPECTATOR_MOVE_HISTORY,
    gameState: makeGameState(),
    variant: 'remove_7s',
    playerCount: 6,
    turnTimer: null,
    lastAskResult: null,
    lastDeclareResult: null,
    roomCode: 'ABC123',
    cardRemovalVariant: 'remove_7s',
    gamePlayerCount: 6,
    onGoHome: jest.fn(),
    onRetry: jest.fn(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SpectatorView', () => {
  it('updates the variant label when the game page changes language', () => {
    function LocalizedSpectator() {
      useLanguage();
      return <SpectatorView {...buildProps()} />;
    }
    render(<LocalizedSpectator />);
    expect(screen.getByText(/Remove 7s \(Classic\)/)).toBeVisible();
    try {
      act(() => selectLanguage('fr'));
      expect(screen.getByText(/Sans les 7 \(classique\)/)).toBeVisible();
    } finally {
      act(() => selectLanguage('en'));
      localStorage.removeItem('literati_language');
    }
  });

  describe('connecting state', () => {
    it('renders spectator-connecting spinner when wsStatus is "connecting"', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'connecting' })} />);
      expect(screen.getByTestId('spectator-connecting')).toBeTruthy();
      expect(screen.queryByTestId('spectator-view')).toBeNull();
    });

    it('renders spectator-connecting spinner when wsStatus is "idle"', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'idle' })} />);
      expect(screen.getByTestId('spectator-connecting')).toBeTruthy();
    });

    it('shows "Connecting to game…" text while connecting', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'connecting' })} />);
      expect(screen.getByText('Connecting to game…')).toBeTruthy();
    });
  });

  describe('error / disconnected state', () => {
    it('renders spectator-error when wsStatus is "error"', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'error' })} />);
      expect(screen.getByTestId('spectator-error')).toBeTruthy();
      expect(screen.queryByTestId('spectator-view')).toBeNull();
    });

    it('renders spectator-error when wsStatus is "disconnected"', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'disconnected' })} />);
      expect(screen.getByTestId('spectator-error')).toBeTruthy();
    });

    it('shows "Connection Lost" message when disconnected', () => {
      render(<SpectatorView {...buildProps({ wsStatus: 'disconnected' })} />);
      expect(screen.getByText('Connection Lost')).toBeTruthy();
    });
  });

  describe('main spectator view (connected)', () => {
    it('renders spectator-view testid in the connected state', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.getByTestId('spectator-view')).toBeTruthy();
    });

    it('renders declared books into the correct half of the center table', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({
              declaredSuits: [
                { halfSuitId: 'low_s', teamId: 1, declaredBy: 'p1' },
                { halfSuitId: 'high_h', teamId: 2, declaredBy: 'p2' },
              ],
            }),
          })}
        />,
      );

      expect(within(screen.getByTestId('table-books-team1')).getByTestId('table-book-low_s')).toBeTruthy();
      expect(within(screen.getByTestId('table-books-team2')).getByTestId('table-book-high_h')).toBeTruthy();
    });

    it('renders the spectator banner (prominent read-only indicator)', () => {
      render(<SpectatorView {...buildProps()} />);
      const banner = screen.getByTestId('spectator-banner');
      expect(banner).toBeTruthy();
      expect(banner.textContent).toContain('Spectating');
    });

    it('spectator banner has role="status" for accessibility', () => {
      render(<SpectatorView {...buildProps()} />);
      const banner = screen.getByTestId('spectator-banner');
      expect(banner.getAttribute('role')).toBe('status');
    });

    it('renders spectator footer with read-only note', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.getByTestId('spectator-footer')).toBeTruthy();
      expect(screen.getByTestId('spectator-readonly-note')).toBeTruthy();
      expect(screen.getByTestId('spectator-readonly-note').textContent).toContain(
        'spectating',
      );
    });

    it('shows a placeholder until a spectator selects a player', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.getByTestId('spectator-god-mode-disabled')).toBeTruthy();
      expect(screen.queryByTestId('spectator-hand-panel')).toBeNull();
    });

    it('reveals the selected player hand and move log when God mode is enabled', () => {
      render(<SpectatorView {...buildProps()} />);

      fireEvent.click(screen.getByTestId('spectator-god-mode-toggle'));
      fireEvent.click(screen.getByTestId('spectator-player-button-p1'));

      const panel = screen.getByTestId('spectator-hand-panel');
      expect(panel).toBeTruthy();
      expect(panel.getAttribute('aria-label')).toBe("Alice's hand");
      expect(screen.getByTestId('mock-spectator-hand').textContent).toContain('1_s');
      expect(screen.getByTestId('mock-spectator-hand').textContent).toContain('5_h');
      expect(screen.getByTestId('spectator-move-log')).toBeTruthy();
      expect(screen.getByTestId('spectator-move-log-list').textContent).toContain('Alice asked Bob');
      expect(screen.getByTestId('spectator-move-log-list').textContent).toContain('Carol declared Low Hearts');
    });

    it('does not reveal hands until God mode is enabled', () => {
      render(<SpectatorView {...buildProps()} />);

      fireEvent.click(screen.getByTestId('spectator-player-button-p1'));

      expect(screen.queryByTestId('spectator-hand-panel')).toBeNull();
      expect(screen.getByTestId('spectator-god-mode-disabled')).toBeTruthy();
    });
  });

  describe('header', () => {
    it('shows the room code in the header', () => {
      render(<SpectatorView {...buildProps({ roomCode: 'XYZ999' })} />);
      expect(screen.getByText('XYZ999')).toBeTruthy();
    });

    it('shows scores in the header', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({ scores: { team1: 3, team2: 5 } }),
          })}
        />,
      );
      // The score display shows T1 and T2 with their scores
      expect(screen.getAllByText(/T1/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/T2/).length).toBeGreaterThan(0);
    });
  });

  describe('turn indicator', () => {
    it('shows whose turn it is when gameState is present', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({ currentTurnPlayerId: 'p1' }),
          })}
        />,
      );
      const indicator = screen.getByTestId('spectator-turn-indicator');
      expect(indicator).toBeTruthy();
      expect(indicator.textContent).toContain('Alice');
    });

    it('shows "Waiting for game to start…" when no current turn player', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({ currentTurnPlayerId: null }),
          })}
        />,
      );
      expect(
        screen.getByText('Waiting for game to start…'),
      ).toBeTruthy();
    });

    it('does not render turn indicator when gameState is null', () => {
      render(<SpectatorView {...buildProps({ gameState: null })} />);
      expect(screen.queryByTestId('spectator-turn-indicator')).toBeNull();
    });
  });

  describe('last move display', () => {
    it('shows last-move text from gameState when present', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({ lastMove: 'Alice asked Bob for 5♥ — No!' }),
          })}
        />,
      );
      const lastMove = screen.getByTestId('spectator-last-move');
      expect(lastMove.textContent).toContain('Alice asked Bob');
    });

    it('does not render last-move element when lastMove is null', () => {
      render(
        <SpectatorView
          {...buildProps({ gameState: makeGameState({ lastMove: null }) })}
        />,
      );
      expect(screen.queryByTestId('spectator-last-move')).toBeNull();
    });

    it('renders narrated bot ask bubbles using the same copy path as players', () => {
      jest.useFakeTimers();
      try {
        render(
          <SpectatorView
            {...buildProps({
              lastAskResult: {
                type: 'ask_result',
                askerId: 'p2',
                targetId: 'p1',
                cardId: '1_h',
                botAskNarration: {
                  reason: 'teammate_signal_followup',
                  sourcePlayerId: 'p4',
                },
                success: true,
                newTurnPlayerId: 'p2',
                lastMove: 'Bob asked Alice for A♥ — got it',
              },
            })}
          />,
        );
        expect(screen.getAllByTestId('mock-player-seat')).toHaveLength(6);

        act(() => {
          jest.advanceTimersByTime(20);
        });

        const bubbleText = screen.getByTestId('ask-speech-bubble-text').textContent ?? '';
        expect(bubbleText).toMatch(
          /^(Following clues|Reading signals)\. Alice, could you spare the A♥\?$/,
        );
        const banner = screen.getByTestId('spectator-last-move');
        expect(banner.textContent).toBe('Bob asked Alice for A♥ - ?');
        expect(banner.querySelector('[data-ask-result]')).toBeNull();
        act(() => jest.advanceTimersByTime(2000));
        expect(banner).toHaveTextContent('Bob asked Alice for A♥ — got it');
        expect(banner.querySelector('[data-ask-result="received"]')).toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not render a blocking declaration modal for a successful declaration', () => {
      render(
        <SpectatorView
          {...buildProps({
            lastDeclareResult: {
              type: 'declaration_result',
              declarerId: 'p1',
              halfSuitId: 'high_h',
              correct: true,
              winningTeam: 2,
              newTurnPlayerId: 'p2',
              assignment: {
                '8_h': 'p2',
                '9_h': 'p2',
                '10_h': 'p4',
                '11_h': 'p4',
                '12_h': 'p6',
                '13_h': 'p6',
              },
              lastMove: 'Alice declared High Hearts — correct! Team 2 scores',
            },
          })}
        />,
      );

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByTestId('declaration-result-overlay')).toBeNull();
      expect(screen.getByTestId('spectator-last-move').textContent).toContain('Team 2 scores');
    });

    it('shows actual holders and marks incorrect guesses', () => {
      render(
        <SpectatorView
          {...buildProps({
            declarationReveal: {
              type: 'declarationFailed',
              declarerId: 'p1',
              halfSuitId: 'low_c',
              winningTeam: 2,
              assignment: {
                '1_c': 'p1',
                '2_c': 'p2',
                '3_c': 'p3',
                '4_c': 'p4',
                '5_c': 'p5',
                '6_c': 'p6',
              },
              wrongAssignmentDiffs: [
                { card: '1_c', claimedPlayerId: 'p1', actualPlayerId: 'p4' },
                { card: '4_c', claimedPlayerId: 'p4', actualPlayerId: 'p1' },
              ],
              actualHolders: {
                '1_c': 'p4',
                '2_c': 'p2',
                '3_c': 'p3',
                '4_c': 'p1',
                '5_c': 'p5',
                '6_c': 'p6',
              },
              lastMove: 'Alice declared Low Clubs — incorrect! Team 2 scores',
            },
          })}
        />,
      );

      const reveal = within(screen.getByRole('region', { name: 'Declared cards by actual holder' }));
      expect(reveal.getByText('4 of 6 correct')).toBeVisible();
      const table = within(reveal.getByRole('table', { name: 'Missed cards' }));
      expect(table.getByRole('columnheader', { name: 'Alice declared' })).toBeVisible();
      const ace = table.getByRole('row', { name: /A of Clubs/ });
      expect(within(ace).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Alice', 'Dave']);
      expect(reveal.getByRole('list')).toHaveTextContent('2♣ → Held by Bob');
    });
  });

  describe('circular game table', () => {
    it('renders the circular game table', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.getByTestId('mock-circular-game-table')).toBeTruthy();
    });

    it('renders player seat chips for each player', () => {
      render(<SpectatorView {...buildProps()} />);
      // 6 players should produce 6 mock seat elements
      const seats = screen.getAllByTestId('mock-player-seat');
      expect(seats.length).toBe(6);
    });
  });

  describe('declared suits', () => {
    it('does not render the in-game half-suit grid even when suits have been declared', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({
              declaredSuits: [
                { halfSuitId: 'low_s', teamId: 1, declaredBy: 'p1' },
                { halfSuitId: 'high_h', teamId: 2, declaredBy: 'p2' },
              ],
            }),
          })}
        />,
      );
      expect(screen.queryByTestId('spectator-declared-suits')).toBeNull();
      expect(screen.queryByTestId('half-suit-slot-low_s')).toBeNull();
      expect(screen.queryByRole('grid', { name: /half-suit scoreboard/i })).toBeNull();
    });

    it('keeps the spectator layout clear when no suits have been declared', () => {
      render(
        <SpectatorView
          {...buildProps({
            gameState: makeGameState({ declaredSuits: [] }),
          })}
        />,
      );
      expect(screen.queryByTestId('spectator-declared-suits')).toBeNull();
      expect(screen.queryAllByRole('gridcell')).toHaveLength(0);
    });
  });

  describe('read-only enforcement (no action controls)', () => {
    it('does not render a declare button', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.queryByTestId('toggle-declare')).toBeNull();
      expect(screen.queryByText(/Declare/)).toBeNull();
    });

    it('does not render a card hand area', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.queryByTestId('player-hand-area')).toBeNull();
    });

    it('does not render an ask-card modal', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.queryByTestId('ask-card-modal')).toBeNull();
    });

  });

  describe('center table', () => {
    it('renders the table center element', () => {
      render(<SpectatorView {...buildProps()} />);
      expect(screen.getByTestId('game-table-center')).toBeTruthy();
    });
  });
});

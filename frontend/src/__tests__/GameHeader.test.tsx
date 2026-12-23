import { fireEvent, render, screen, within } from '@testing-library/react';
import GameHeader from '@/components/GameHeader';
import type { PublicGameState } from '@/types/game';

jest.mock('@/contexts/VoiceContext', () => ({ useVoice: () => ({ canJoin: false }) }));

const onOpenPlayers = jest.fn();

function _renderHeader(ours: string[], theirs: string[], myTeamId: 1 | 2 = 1) {
  const _suits = (ids: string[], teamId: 1 | 2) => ids.map(halfSuitId => ({ halfSuitId, teamId, declaredBy: 'p' }));
  const gameState = {
    status: 'active', scores: { team1: ours.length, team2: theirs.length },
    declaredSuits: [..._suits(ours, 1), ..._suits(theirs, 2)],
    tiebreakerWinner: ours.includes('high_d') ? 1 : theirs.includes('high_d') ? 2 : null,
  } as unknown as PublicGameState;
  render(<GameHeader gameState={gameState} myTeamId={myTeamId} wsStatus="connected" onGoHome={jest.fn()} onBotSpeed={jest.fn()}
    onAbandon={jest.fn()} abandonPending={false} error={null} guestVoiceSeat={false} voiceToken={null} onOpenPlayers={onOpenPlayers} />);
}

const four = ['low_h', 'low_d', 'low_c', 'low_s'];

it.each([
  ['5–0', [...four, 'high_h'], [], 'Your team has won. 3 sets left to play.'],
  ['5–2', [...four, 'high_h'], ['high_s', 'high_c'], 'Your team has won. 1 set left to play.'],
  ['four sets with High Diamonds', ['low_h', 'low_d', 'low_c', 'high_d'], ['high_s'], 'Your team has won. 3 sets left to play.'],
])('announces a decided game at %s', (_name, ours, theirs, notice) => {
  _renderHeader(ours, theirs);
  expect(screen.getByTestId('clinch-notice')).toHaveTextContent(notice);
});

it('names the other team when it is the one that cannot be caught', () => {
  _renderHeader([...four, 'high_h'], ['high_s'], 2);
  expect(screen.getByTestId('clinch-notice')).toHaveTextContent('The other team has won. 2 sets left to play.');
});

it.each([
  ['four sets with High Diamonds still open', four, ['high_s', 'high_c']],
  ['four sets with High Diamonds lost', four, ['high_s', 'high_c', 'high_d']],
  ['a finished table', [...four, 'high_h'], ['high_s', 'high_c', 'high_d']],
])('stays quiet at %s', (_name, ours, theirs) => {
  _renderHeader(ours, theirs);
  expect(screen.queryByTestId('clinch-notice')).not.toBeInTheDocument();
});

it('marks the High Diamonds winner on a 4–4 score', () => {
  _renderHeader(four, ['high_h', 'high_s', 'high_c', 'high_d']);
  expect(screen.getByTestId('game-score')).toHaveTextContent(/^Us 4·♦4 Them$/);
});

it('opens the rules from the game menu and gives the focus back on the way out', () => {
  // jsdom has neither showModal nor close.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; fireEvent(this, new Event('close')); };
  _renderHeader([], []);
  fireEvent.click(screen.getByTestId('game-menu-toggle'));
  fireEvent.click(screen.getByRole('button', { name: 'How to play' }));

  const rules = screen.getByRole('dialog', { name: 'Literature: a game of memory and fun' });
  expect(screen.queryByRole('group', { name: 'Game controls' })).not.toBeInTheDocument();
  expect(within(rules).getByRole('heading')).toHaveFocus();

  fireEvent.click(within(rules).getByRole('button', { name: 'Lets Go!' }));
  fireEvent.click(within(rules).getByRole('button', { name: 'Raj' }));
  fireEvent.click(within(rules).getByRole('button', { name: 'Got it' }));
  fireEvent.click(within(rules).getByRole('button', { name: 'Understood!' }));
  fireEvent.click(within(rules).getByRole('button', { name: 'Keep playing' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByTestId('game-menu-toggle')).toHaveFocus();
});

it('opens the Players list from the game menu, closed again behind it', () => {
  _renderHeader([], []);
  fireEvent.click(screen.getByTestId('game-menu-toggle'));
  fireEvent.click(screen.getByRole('button', { name: 'Players' }));
  expect(onOpenPlayers).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('group', { name: 'Game controls' })).not.toBeInTheDocument();
  expect(screen.getByTestId('game-menu-toggle')).toHaveFocus();
});

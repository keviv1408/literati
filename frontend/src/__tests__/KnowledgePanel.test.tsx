import { fireEvent, render, screen, within } from '@testing-library/react';
import KnowledgePanel from '@/components/KnowledgePanel';
import type { GamePlayer } from '@/types/game';

const maya: GamePlayer = {
  playerId: 'maya', displayName: 'Maya', avatarId: null, teamId: 2, seatIndex: 1,
  cardCount: 8, isBot: false, isGuest: true, isCurrentTurn: false,
};
const props = {
  players: [maya], myPlayerId: 'me', myHand: ['11_c'], variant: 'remove_7s' as const,
  askHistory: [{ askerId: 'maya', targetId: 'me', cardId: '12_c', success: true }],
  declaredSuits: ['low_d'],
};

it('opens on the selected half-suit and keeps public clues scoped to its six ranks', () => {
  const { rerender } = render(<KnowledgePanel {...props} selectedSuit="high_c" />);
  fireEvent.click(screen.getByRole('button', { name: 'Hints' }));
  const panel = within(screen.getByRole('region', { name: 'Memory hints' }));
  expect(panel.getAllByRole('term')).toHaveLength(6);
  expect(panel.getByText('Maya has it')).toBeVisible();
  expect(panel.getByText('In your hand')).toBeVisible();
  expect(panel.getByText('Asked about this set earlier: Maya')).toBeVisible();
  rerender(<KnowledgePanel {...props} selectedSuit="low_c" />);
  expect(panel.queryByText('Maya has it')).toBeNull();
  expect(panel.getAllByText('No clue yet')).toHaveLength(6);
});

it('hides hints for a declared set', () => {
  render(<KnowledgePanel {...props} selectedSuit="low_d" />);
  expect(screen.queryByRole('button', { name: 'Hints' })).toBeNull();
});

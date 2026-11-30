/**
 * @jest-environment jsdom
 */

import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import InlineDeclareTray from '@/components/InlineDeclareTray';
import { getHalfSuitCards } from '@/types/game';

function _renderTray(overrides: Partial<React.ComponentProps<typeof InlineDeclareTray>> = {}) {
  const props: React.ComponentProps<typeof InlineDeclareTray> = {
    halfSuitId: 'low_s',
    cards: getHalfSuitCards('low_s', 'remove_7s'),
    assignment: { '1_s': 'me' },
    players: [{ playerId: 'p2', displayName: 'Amy', teamId: 1, seatIndex: 2, cardCount: 4, isBot: false, isGuest: true, avatarId: null, isCurrentTurn: false }],
    myPlayerId: 'me',
    selectedCard: null,
    onTapCard: jest.fn(),
    onTimerExpiry: jest.fn(),
    isLoading: false,
    onConfirm: jest.fn(),
    onCancel: jest.fn(),
    ...overrides,
  };
  return { ...render(<InlineDeclareTray {...props} />), props };
}

describe('InlineDeclareTray', () => {
  it('keeps the six cards in rank order and shows their current holders', () => {
    const { props, rerender } = _renderTray();
    const tray = screen.getByTestId('inline-declare-tray');
    const slots = Array.from(tray.querySelectorAll('.declare-slot'));
    expect(slots).toHaveLength(6);
    expect(slots[0]).toHaveTextContent('You');
    expect(within(slots[0] as HTMLElement).queryByRole('button')).toBeNull();
    const firstMissing = within(tray).getByRole('button', { name: /2♠/ });
    fireEvent.click(firstMissing);
    expect(props.onTapCard).toHaveBeenCalledWith('2_s');

    rerender(<InlineDeclareTray {...props} assignment={{ ...props.assignment, '2_s': 'p2' }} />);
    expect(slots[1]).toHaveTextContent('Amy');
    expect(within(tray).getByRole('button', { name: /2♠, assigned to Amy/ })).toBe(firstMissing);
    expect(Array.from(tray.querySelectorAll('.declare-slot'))).toEqual(slots);
  });

  it('keeps Confirm disabled until all six cards have a holder and provides explicit cancellation', () => {
    const { rerender, props } = _renderTray();
    const confirm = screen.getByTestId('inline-declare-confirm');
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByTestId('inline-declare-cancel'));
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    rerender(<InlineDeclareTray {...props} assignment={Object.fromEntries(props.cards.map(card => [card, 'me']))} />);
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
  });
});

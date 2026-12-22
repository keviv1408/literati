/**
 * @jest-environment jsdom
 */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import InlineAskTray, { getAvailableAskHalfSuits } from '@/components/InlineAskTray';
import type { DeclaredSuit } from '@/types/game';

function renderTray(overrides: Partial<React.ComponentProps<typeof InlineAskTray>> = {}) {
  const props: React.ComponentProps<typeof InlineAskTray> = {
    myHand: ['3_h', '5_h', '9_s'],
    variant: 'remove_7s',
    halfSuitId: 'low_h',
    selectedCardIds: [],
    onToggleCard: jest.fn(),
    isLoading: false,
    ...overrides,
  };

  return { ...render(<InlineAskTray {...props} />), props };
}

describe('InlineAskTray', () => {
  it.each([
    ['remove_7s', [1, 2, 3, 4, 5, 6]],
    ['remove_8s', [1, 2, 3, 4, 5, 6]],
    ['remove_2s', [1, 3, 4, 5, 6, 7]],
  ] as const)('shows six ordered ranks for %s and prevents asking for held cards', (variant, ranks) => {
    const { props } = renderTray({ variant });
    expect(screen.getAllByRole('button').map(button => button.dataset.testid)).toEqual(
      ranks.map(rank => `inline-ask-card-${rank}_h`),
    );
    for (const card of ['3_h', '5_h']) {
      const held = screen.getByTestId(`inline-ask-card-${card}`);
      expect(held).toBeDisabled();
      expect(held).toHaveTextContent('In hand');
      fireEvent.click(held);
    }
    expect(props.onToggleCard).not.toHaveBeenCalled();
  });

  it('calls onToggleCard when an ask card is picked', () => {
    const onToggleCard = jest.fn();
    renderTray({ onToggleCard });
    fireEvent.click(screen.getByTestId('inline-ask-card-1_h'));
    expect(onToggleCard).toHaveBeenCalledWith('1_h');
  });

  it('ignores taps while an ask is on its way', () => {
    const { props } = renderTray({ isLoading: true });
    for (const card of screen.getAllByRole('button')) {
      expect(card).toBeDisabled();
      fireEvent.click(card);
    }
    expect(props.onToggleCard).not.toHaveBeenCalled();
  });

  it('keeps both selected cards marked in the tray', () => {
    renderTray({ selectedCardIds: ['1_h', '2_h'] });
    expect(screen.getByTestId('inline-ask-card-1_h')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('inline-ask-card-2_h')).toHaveAttribute('aria-pressed', 'true');
  });

  it('does not render the old back/cancel tray controls', () => {
    renderTray();
    expect(screen.queryByTestId('inline-ask-back')).toBeNull();
    expect(screen.queryByTestId('inline-ask-cancel')).toBeNull();
  });

  it('filters declared and completed half-suits from the askable helper', () => {
    const declaredSuits: DeclaredSuit[] = [
      { halfSuitId: 'low_h', teamId: 1, declaredBy: 'p1' },
    ];

    expect(
      getAvailableAskHalfSuits(['1_h', '2_h', '3_h', '4_h', '5_h', '6_h', '9_s'], [], 'remove_7s'),
    ).toEqual(['high_s']);

    expect(
      getAvailableAskHalfSuits(['3_h', '5_h', '9_s'], declaredSuits, 'remove_7s'),
    ).toEqual(['high_s']);
  });
});

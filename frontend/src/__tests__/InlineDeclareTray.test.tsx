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
    isLoading: false,
    onConfirm: jest.fn(),
    onCancel: jest.fn(),
    ...overrides,
  };
  return { ...render(<InlineDeclareTray {...props} />), props };
}

describe('InlineDeclareTray', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('keeps the six cards in rank order and shows their current holders', () => {
    const { props, rerender } = _renderTray();
    const tray = screen.getByTestId('inline-declare-tray');
    const slots = Array.from(tray.querySelectorAll('.declare-slot'));
    expect(slots).toHaveLength(6);
    expect(slots[0]).toHaveTextContent('You');
    expect(within(slots[1] as HTMLElement).getByText('Unassigned')).toHaveClass('sr-only');
    expect(within(slots[0] as HTMLElement).queryByRole('button')).toBeNull();
    const firstMissing = within(tray).getByRole('button', { name: /2♠/ });
    fireEvent.click(firstMissing);
    expect(props.onTapCard).toHaveBeenCalledWith('2_s');

    rerender(<InlineDeclareTray {...props} assignment={{ ...props.assignment, '2_s': 'p2' }} />);
    expect(slots[1]).toHaveTextContent('Amy');
    expect(within(tray).getByRole('button', { name: /2♠, assigned to Amy/ })).toBe(firstMissing);
    expect(Array.from(tray.querySelectorAll('.declare-slot'))).toEqual(slots);
  });

  it('keeps Confirm disabled until all six cards have a holder', () => {
    const { rerender, props } = _renderTray();
    const confirm = screen.getByTestId('inline-declare-confirm');
    expect(confirm).toBeDisabled();
    rerender(<InlineDeclareTray {...props} assignment={Object.fromEntries(props.cards.map(card => [card, 'me']))} />);
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('cannot be sent twice or cancelled while the declaration is on its way', () => {
    const cards = getHalfSuitCards('low_s', 'remove_7s');
    const { props } = _renderTray({ isLoading: true, assignment: Object.fromEntries(cards.map(card => [card, 'p2'])) });
    const confirm = screen.getByTestId('inline-declare-confirm');
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent('Declaring...');
    fireEvent.click(confirm);
    fireEvent.click(document.body);
    // Taken, so that Back in the Android app does not leave the game either.
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false);
    for (const card of screen.getAllByTestId('declare-draggable-card')) fireEvent.click(card);
    expect(props.onConfirm).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
    expect(props.onTapCard).not.toHaveBeenCalled();
  });

  it('shows the clock only when the turn has a deadline', () => {
    const { rerender, props } = _renderTray({ timer: { expiresAt: Date.now() + 25_000, durationMs: 30_000 } });
    expect(within(screen.getByTestId('inline-declare-tray')).getByTestId('declaration-timer-seconds')).toHaveTextContent('25s');
    rerender(<InlineDeclareTray {...props} timer={null} />);
    expect(screen.queryByTestId('declaration-timer-bar')).toBeNull();
  });

  it('offers outside-tap and keyboard cancellation', () => {
    const { props } = _renderTray();
    expect(screen.queryByRole('button', { name: 'Cancel Declaration' })).toBeNull();
    fireEvent.click(screen.getByText('Tap outside to cancel.'));
    expect(props.onCancel).not.toHaveBeenCalled();
    fireEvent.click(document.body);
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onCancel).toHaveBeenCalledTimes(2);
  });

  it('can be closed while the connection is gone, but not by a stray tap', () => {
    const { props } = _renderTray({ disabled: true });
    fireEvent.click(document.body);
    expect(props.onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onCancel).toHaveBeenCalledWith(true);
  });

  it('says what one wrong card costs before the player confirms', () => {
    const { rerender, props } = _renderTray();
    expect(screen.getByTestId('declare-card-prompt')).toHaveTextContent('Drag or tap a card to assign.');
    rerender(<InlineDeclareTray {...props} assignment={Object.fromEntries(props.cards.map(card => [card, 'me']))} />);
    expect(screen.getByTestId('declare-card-prompt')).toHaveTextContent('One mistake and the other team scores.');
  });

  describe('with the table and the header around it', () => {
    function _renderAtTable(overrides: Partial<React.ComponentProps<typeof InlineDeclareTray>> = {}) {
      const result = _renderTray(overrides);
      const around = document.createElement('div');
      around.innerHTML = `
        <header class="player-header"><button aria-expanded="false">menu</button><dialog><button>keep playing</button></dialog></header>
        <div class="game-table-seat"><button>seat</button></div>
        <main>felt</main>`;
      document.body.append(around);
      return { ...result, around };
    }
    function _tap(element: Element) {
      fireEvent.pointerDown(element);
      fireEvent.click(element, { detail: 1 });
    }

    it.each([['no card picked', null], ['a card picked', '2_s']])('keeps the draft when a seat is tapped with %s', (_name, selectedCard) => {
      const { props, around } = _renderAtTable({ selectedCard });
      _tap(around.querySelector('.game-table-seat button')!);
      _tap(around.querySelector('.game-table-seat button')!);
      expect(props.onCancel).not.toHaveBeenCalled();
      _tap(around.querySelector('main')!);
      expect(props.onCancel).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft while the menu opens and closes', () => {
      const { props, around } = _renderAtTable();
      const menu = around.querySelector('header button')!;
      _tap(menu);
      menu.setAttribute('aria-expanded', 'true');
      fireEvent.keyDown(document, { key: 'Escape' });
      _tap(around.querySelector('main')!);
      expect(props.onCancel).not.toHaveBeenCalled();

      menu.setAttribute('aria-expanded', 'false');
      _tap(around.querySelector('main')!);
      expect(props.onCancel).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft while a header dialog is open', () => {
      const { props, around } = _renderAtTable();
      around.querySelector('dialog')!.setAttribute('open', '');
      fireEvent.keyDown(document, { key: 'Escape' });
      _tap(around.querySelector('dialog button')!);
      expect(props.onCancel).not.toHaveBeenCalled();
    });
  });
});

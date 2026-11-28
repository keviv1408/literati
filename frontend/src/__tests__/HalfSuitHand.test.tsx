import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import HalfSuitHand from '@/components/HalfSuitHand';

it('keeps groups and ranks in table order when a card arrives', () => {
  const hand = ['13_d', '8_s', '2_d', '3_c', '9_h', '10_d', '3_h'];
  const { rerender } = render(<HalfSuitHand hand={hand} variant="remove_7s" />);
  const groups = () => within(screen.getByTestId('card-hand')).getAllByRole('button');
  const labels = ['Low Hearts', 'High Hearts', 'Low Clubs', 'Low Diamonds', 'High Diamonds', 'High Spades'];
  expect(groups().map(button => button.getAttribute('aria-label'))).toEqual(labels);
  rerender(<HalfSuitHand hand={['6_d', ...hand]} newlyArrivedCardId="6_d" variant="remove_7s" />);
  expect(groups().map(button => button.getAttribute('aria-label'))).toEqual(labels);
  expect(screen.getByRole('button', { name: 'Low Diamonds' })).toHaveAccessibleDescription('2♦, 6♦');
  expect(screen.getByRole('button', { name: 'High Diamonds' })).toHaveAccessibleDescription('10♦, K♦');
  expect(within(screen.getByTestId('card-wrapper-6_d')).getByTestId('card-flip-wrapper')).toBeInTheDocument();
});

it('offers one keyboard stop per available half-suit', async () => {
  const user = userEvent.setup();
  const onSelect = jest.fn();
  render(<HalfSuitHand hand={['3_h', '7_d', '6_d', '8_d']} variant="remove_2s"
    available={['low_d', 'high_d']} onSelect={onSelect} />);
  expect(screen.getByRole('button', { name: 'Low Hearts' })).toBeDisabled();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Low Diamonds' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onSelect).toHaveBeenLastCalledWith('low_d');
  await user.tab();
  await user.keyboard(' ');
  expect(onSelect).toHaveBeenLastCalledWith('high_d');
});

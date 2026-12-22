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

it.each([null, '2_s'])('flips no card when the arriving card is %s', arriving => {
  render(<HalfSuitHand hand={['5_s', '6_s', '8_h']} newlyArrivedCardId={arriving} variant="remove_7s" />);
  expect(screen.queryByTestId('card-flip-wrapper')).toBeNull();
});

it('flips only the arriving card', () => {
  render(<HalfSuitHand hand={['5_s', '6_s', '8_h']} newlyArrivedCardId="5_s" variant="remove_7s" />);
  expect(screen.getAllByTestId('card-flip-wrapper')).toEqual([
    within(screen.getByTestId('card-wrapper-5_s')).getByTestId('card-flip-wrapper'),
  ]);
});

it('disables every half-suit while the player cannot act', () => {
  render(<HalfSuitHand hand={['3_h', '9_h']} available={['low_h', 'high_h']} variant="remove_7s" />);
  for (const group of screen.getAllByRole('button')) expect(group).toBeDisabled();
});

it('announces the size of the hand and says when it is empty', () => {
  const { rerender } = render(<HalfSuitHand hand={['3_h', '9_h']} variant="remove_7s" />);
  expect(screen.getByRole('group', { name: 'Your hand: 2 cards' })).toBeInTheDocument();
  rerender(<HalfSuitHand hand={['3_h']} variant="remove_7s" />);
  expect(screen.getByRole('group', { name: 'Your hand: 1 card' })).toBeInTheDocument();
  rerender(<HalfSuitHand hand={[]} variant="remove_7s" />);
  expect(screen.getByTestId('card-hand-empty')).toHaveTextContent('No cards in hand.');
});

describe('a hand wider than the screen', () => {
  const _GROUP_PX = 72;
  const hand = ['3_h', '9_h', '3_c', '9_c', '3_d'];
  let scrolled: number;

  beforeEach(() => {
    scrolled = 0;
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(3 * _GROUP_PX);
    jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(5 * _GROUP_PX);
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (!this.classList.contains('hand-half-suit')) return new DOMRect(0, 0, 3 * _GROUP_PX, 90);
      return new DOMRect(Array.from(this.parentElement!.children).indexOf(this) * _GROUP_PX - scrolled, 0, _GROUP_PX, 90);
    });
    Element.prototype.scrollBy = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(Element.prototype, 'scrollBy');
  });

  it('counts the groups past the edge and moves on to them', async () => {
    render(<HalfSuitHand hand={hand} variant="remove_7s" />);
    await userEvent.click(screen.getByRole('button', { name: 'Show 2 more half-suits' }));
    expect(Element.prototype.scrollBy).toHaveBeenCalledWith({ left: 3 * _GROUP_PX - 24 });
  });

  it('brings a card that lands past the edge into view and leaves focus alone', () => {
    const { rerender } = render(<HalfSuitHand hand={hand} variant="remove_7s" />);
    screen.getByRole('button', { name: 'Show 2 more half-suits' }).focus();
    rerender(<HalfSuitHand hand={[...hand, '4_h']} newlyArrivedCardId="4_h" variant="remove_7s" />);
    expect(Element.prototype.scrollBy).not.toHaveBeenCalled();
    rerender(<HalfSuitHand hand={[...hand, '4_h', '4_d']} newlyArrivedCardId="4_d" variant="remove_7s" />);
    expect(Element.prototype.scrollBy).toHaveBeenCalledWith({ left: 2 * _GROUP_PX + 24 });
    expect(screen.getByRole('button', { name: 'Show 2 more half-suits' })).toHaveFocus();
  });
});

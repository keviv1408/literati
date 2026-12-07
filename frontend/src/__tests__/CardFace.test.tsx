import { render } from '@testing-library/react';
import CardFace from '@/components/CardFace';

it('prints Saturday Morning indexes directly over the illustration at Impossible Hotel size', () => {
  const { container, rerender } = render(<CardFace rank={10} suit="c" deckId="impossible-hotel" />);
  const hotelRank = container.querySelector('text')!;
  const hotelPip = container.querySelector('path')!;

  rerender(<CardFace key="anime" rank={10} suit="c" deckId="saturday-morning" />);
  const ranks = container.querySelectorAll('text');
  const pips = container.querySelectorAll('path');
  expect(container.querySelector('rect')).toBeNull();
  expect(ranks).toHaveLength(2);
  expect(pips).toHaveLength(2);
  for (const rank of ranks) {
    expect(rank).toHaveTextContent('10');
    for (const attribute of ['font-size', 'font-weight', 'font-family', 'x', 'y', 'textLength']) {
      expect(rank.getAttribute(attribute)).toBe(hotelRank.getAttribute(attribute));
    }
  }
  for (const pip of pips) {
    expect(pip.getAttribute('d')).toBe(hotelPip.getAttribute('d'));
    expect(pip.getAttribute('transform')).toBe(hotelPip.getAttribute('transform'));
  }
});

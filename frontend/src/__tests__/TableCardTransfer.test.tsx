import React from 'react';
import { act, render } from '@testing-library/react';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import { createRetrievalScene } from '@/components/creatures/retrievalScene';
import AskDeniedAnimation from '@/components/AskDeniedAnimation';
import { FLIGHT_DURATION_MS } from '@/components/CardFlightAnimation';
import type { AskDeniedCueState, CardFlightState } from '@/hooks/useAskResultAnimations';
import { docksideStoryGrabs } from '@/components/creatures/docksideStoryGrabs';
import type { StoryStage } from '@/components/creatures/storyStage';
import { playStoryPickup } from '@/components/creatures/storyPickup';

jest.mock('@/components/creatures/retrievalScene', () => ({ createRetrievalScene: jest.fn() }));

function _frogContext() {
  return Object.fromEntries([
    'resetTransform', 'clearRect', 'setTransform', 'save', 'restore', 'translate', 'rotate', 'scale',
    'drawImage', 'beginPath', 'rect', 'moveTo', 'lineTo', 'closePath', 'clip', 'quadraticCurveTo',
    'bezierCurveTo', 'stroke',
  ].map(method => [method, jest.fn()])) as unknown as CanvasRenderingContext2D;
}

it('extends the frog’s tongue to a distant card with its body planted, then reels the card home', () => {
  const stage: StoryStage = {
    ctx: _frogContext(), target: { x: 3, y: -1.6 }, t: 0,
    sprite: jest.fn(), slice: jest.fn(), hold: jest.fn(),
  };
  for (const t of [0.05, 0.18, 0.36]) {
    stage.t = t;
    docksideStoryGrabs.frog(stage);
    expect(stage.hold).not.toHaveBeenCalled();
  }
  for (const t of [0.45, 0.67, 0.9]) {
    stage.t = t;
    docksideStoryGrabs.frog(stage);
  }
  const grips = jest.mocked(stage.hold).mock.calls;
  expect(grips[0][0]).toBeCloseTo(stage.target.x);
  expect(grips[0][1]).toBeCloseTo(stage.target.y);
  expect(grips[1][0]).toBeLessThan(grips[0][0]);
  expect(Math.hypot(grips[2][0], grips[2][1])).toBeLessThan(0.5);
  for (const [, x, y] of jest.mocked(stage.sprite).mock.calls) expect(Math.hypot(x, y)).toBeLessThan(0.1);
});

it('waits for the illustrated grab sheet, then restores the original seat when interrupted', () => {
  jest.useFakeTimers();
  const portrait = document.createElement('div');
  const layer = document.createElement('div');
  const card = document.createElement('div');
  const image = document.createElement('img');
  layer.append(card);
  jest.spyOn(window, 'Image').mockImplementation(() => image);
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(_frogContext());
  jest.spyOn(layer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 320));
  jest.spyOn(portrait, 'getBoundingClientRect').mockReturnValue(new DOMRect(18, 220, 80, 80));
  const motion = new EventTarget() as MediaQueryList;
  const stop = playStoryPickup('frog', portrait, card, {
    askerId: 'maya', cardId: '2_d', fromX: 320, fromY: 65, toX: 58, toY: 260,
  }, 2000, motion);
  try {
    jest.advanceTimersByTime(200);
    expect(card.style.transform).toBe('none');
    expect(portrait).not.toHaveAttribute('data-story-away');
    image.dispatchEvent(new Event('load'));
    jest.advanceTimersByTime(350);
    expect(card.style.transform).toBe('none');
    expect(layer.querySelector('canvas')).not.toBeNull();
    expect(portrait).toHaveAttribute('data-story-away');
    jest.advanceTimersByTime(1000);
    expect(card.style.transform).toContain('translate3d');
    motion.dispatchEvent(new Event('change'));
    expect(layer.querySelector('canvas')).toBeNull();
    expect(card.style.transform).toBe('');
    expect(portrait).not.toHaveAttribute('data-story-away');
  } finally {
    stop?.();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

it('shows the denial on the respondent, restores the seat, and ignores a late sheet after interruption', () => {
  const table = document.createElement('div');
  const seat = document.createElement('div');
  const asker = document.createElement('div');
  const portrait = document.createElement('div');
  const sheet = document.createElement('img');
  const image = jest.spyOn(window, 'Image').mockImplementation(() => sheet);
  table.className = 'game-table-space';
  portrait.className = asker.className = 'speech-avatar';
  portrait.dataset.storyPortrait = asker.dataset.storyPortrait = '';
  portrait.dataset.creature = 'octopus';
  asker.dataset.creature = 'frog';
  seat.append(portrait);
  table.append(seat, asker);
  const cue = { askerId: 'maya', targetId: 'ana', cardId: '4_d' as const, durationMs: 1500, seat };
  const complete = jest.fn();
  const view = render(<AskDeniedAnimation cue={cue} onComplete={complete} />);
  try {
    expect(sheet.src).toContain('/octopus-deny-v1.webp');
    expect(portrait.querySelector('.story-denial')).toBeNull();
    sheet.dispatchEvent(new Event('load'));
    expect(portrait.querySelector('.story-denial img')).toBe(sheet);
    expect(asker).toBeEmptyDOMElement();
    expect(view.getByTestId('ask-denied-card')).toBeVisible();
    view.rerender(<AskDeniedAnimation cue={{ ...cue }} onComplete={complete} />);
    expect(portrait).toBeEmptyDOMElement();
    view.unmount();
    sheet.dispatchEvent(new Event('load'));
    expect(portrait).toBeEmptyDOMElement();
    expect(complete).not.toHaveBeenCalled();
  } finally {
    image.mockRestore();
  }
});

it.each(['frog','sly','mango','agent-hue','sir-stretchalot'])('waits for a successful %s grab and keeps a denied card visible on interruption', async creature => {
  jest.useFakeTimers();
  const replacements = {
    WebGL2RenderingContext: class {},
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    CSS: { escape: (value: string) => value },
  };
  const original = new Map(Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(window, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(window, key, { configurable: true, writable: true, value });
  }
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 48, height: 48, left: 0, top: 0, right: 48, bottom: 48, x: 0, y: 0, toJSON() {},
  });
  let finish: (() => void) | undefined;
  const stop = () => { const callback = finish; finish = undefined; callback?.(); };
  jest.mocked(createRetrievalScene).mockReturnValue({
    warm: jest.fn(), deny: (_seats, _duration, onStop) => { finish = onStop; }, play: (_args, onStop) => { finish = onStop; }, stop, dispose: stop,
  });
  const complete = jest.fn();
  const content = (flight: CardFlightState | null, denial?: AskDeniedCueState) => <div className="game-table-space">
    <div data-player-id="asker"><span className="speech-avatar" data-creature={creature} /></div>
    <div data-player-id="other"><span className="speech-avatar" data-creature={creature} /></div>
    <TableCardTransfer denial={denial} flight={flight} onComplete={complete} />
  </div>;
  const view = render(content(null));
  try {
    await act(async () => {});
    const flight = { askerId: 'asker', cardId: '6_d', fromX: 4, fromY: 6, toX: 20, toY: 30 } as const;
    view.rerender(content(flight));
    expect(finish).toBeDefined();
    view.rerender(content({ ...flight, cardId: '4_d' }));
    act(() => jest.advanceTimersByTime(FLIGHT_DURATION_MS + 100));
    expect(complete).not.toHaveBeenCalled();
    const receivedCard = view.getByTestId('card-flight-card');
    expect(receivedCard).toBeVisible();
    act(stop);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(receivedCard).not.toBeVisible();
    view.rerender(content({ ...flight, cardId: '4_d' }));
    expect(view.getByTestId('card-flight-card')).toBe(receivedCard);
    expect(receivedCard).toBeVisible();
    const targetSeat = view.container.querySelector<HTMLElement>('[data-player-id="other"]')!;
    view.rerender(content(null, {
      askerId: 'asker', targetId: 'other', cardId: '4_d',
      seat: targetSeat, durationMs: 4000,
    }));
    expect(view.container.querySelectorAll('[data-denial-role]')).toHaveLength(2);
    expect(view.queryByTestId('card-flight-card')).toBeNull();
    expect(view.getByTestId('ask-denied-animation').parentElement).toBe(targetSeat.parentElement);
    act(() => jest.advanceTimersByTime(80));
    act(stop);
    expect(view.container.querySelectorAll('[data-denial-role]')).toHaveLength(0);
    expect(complete).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(4000 - 81));
    expect(complete).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(1));
    expect(complete).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    jest.restoreAllMocks();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(window, key, descriptor);
      else Reflect.deleteProperty(window, key);
    }
    jest.useRealTimers();
  }
});

it.each(['1', '7'])('places the full denial card beside phone seat %s in an eight-player game', targetId => {
  const tableBounds = new DOMRect(8, 88, 386, 466);
  const seatsAt = [[157, 442], [265, 407], [308, 285], [265, 166], [161, 116], [59, 166], [15, 285], [59, 407]];
  const tiles = seatsAt.map(([x, y], i) => new DOMRect(x, y, i === 0 ? 88 : 80, i === 0 ? 98 : 72));
  const seats = seatsAt.map((_, index) => (
    <div className="game-table-seat" key={index}>
      <div data-player-id={index}><span className="speech-avatar" /></div>
    </div>
  ));
  const table = (cue?: AskDeniedCueState) => <div className="game-table-space">
    {seats}
    {cue && <AskDeniedAnimation cue={cue} onComplete={jest.fn()} />}
  </div>;
  const view = render(table());
  const seat = view.container.querySelector<HTMLElement>(`[data-player-id="${targetId}"]`)!;
  const bounds = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const id = this.closest<HTMLElement>('[data-player-id]')?.dataset.playerId;
    if (id !== undefined) return tiles[Number(id)];
    if (this.classList.contains('game-table-space')) return tableBounds;
    return new DOMRect(0, 0, 48, 72);
  });
  try {
    view.rerender(table({ askerId: '0', targetId, cardId: '9_s', seat, durationMs: 4000 }));
    const card = view.getByTestId('ask-denied-animation');
    const left = tableBounds.left + parseFloat(card.style.left);
    const top = tableBounds.top + parseFloat(card.style.top);
    const right = left + 48;
    const bottom = top + 72;
    const respondent = seat.getBoundingClientRect();
    expect(left >= tableBounds.left && right <= tableBounds.right).toBe(true);
    expect(top >= tableBounds.top && bottom <= tableBounds.bottom).toBe(true);
    const gap = Math.hypot(Math.max(left - respondent.right, respondent.left - right, 0),
      Math.max(top - respondent.bottom, respondent.top - bottom, 0));
    expect(gap).toBeGreaterThanOrEqual(2);
    expect(gap).toBeLessThanOrEqual(6);
    for (const tile of tiles) {
      expect(right <= tile.left || left >= tile.right || bottom <= tile.top || top >= tile.bottom).toBe(true);
    }
  } finally {
    bounds.mockRestore();
    view.unmount();
  }
});

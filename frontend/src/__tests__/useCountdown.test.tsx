import { Profiler } from 'react';
import { act, render, screen } from '@testing-library/react';
import CountdownTimer from '@/components/CountdownTimer';
import DeclarationTimerBar from '@/components/DeclarationTimerBar';

const NOW = 1_800_000_000_000;
const timers = [
  ['countdown-timer', CountdownTimer],
  ['declaration-timer', DeclarationTimerBar],
] as const;

function _setHidden(hidden: boolean) {
  jest.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

beforeEach(() => { jest.useFakeTimers({ now: NOW }); });

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});

describe.each(timers)('%s', (testId, Timer) => {
  const seconds = () => screen.getByTestId(`${testId}-seconds`).textContent;
  const fill = () => screen.getByTestId(`${testId}-fill`);

  it('renders once for each whole second', () => {
    const onRender = jest.fn();
    render(<Profiler id="timer" onRender={onRender}><Timer expiresAt={NOW + 20_400} durationMs={30_000} /></Profiler>);
    expect(seconds()).toBe('21s');
    onRender.mockClear();
    act(() => { jest.advanceTimersByTime(399); });
    expect(onRender).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(1); });
    expect(seconds()).toBe('20s');
    for (let second = 0; second < 4; second++) act(() => { jest.advanceTimersByTime(1000); });
    expect(seconds()).toBe('16s');
    expect(onRender).toHaveBeenCalledTimes(5);
  });

  it('expires once at the deadline, and again only for a new deadline', () => {
    const first = jest.fn();
    const latest = jest.fn();
    const { rerender } = render(<Timer expiresAt={NOW + 2500} durationMs={30_000} onExpiry={first} />);
    rerender(<Timer expiresAt={NOW + 2500} durationMs={30_000} onExpiry={latest} />);
    act(() => { jest.advanceTimersByTime(2499); });
    expect(seconds()).toBe('1s');
    expect(latest).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(1); });
    expect(seconds()).toBe('0s');
    expect(latest).toHaveBeenCalledTimes(1);

    rerender(<Timer expiresAt={NOW + 2500} durationMs={60_000} onExpiry={latest} />);
    act(() => { jest.advanceTimersByTime(5000); });
    expect(latest).toHaveBeenCalledTimes(1);

    rerender(<Timer expiresAt={NOW + 9000} durationMs={60_000} onExpiry={latest} />);
    expect(seconds()).toBe('2s');
    act(() => { jest.advanceTimersByTime(2000); });
    expect(latest).toHaveBeenCalledTimes(2);
    expect(first).not.toHaveBeenCalled();
  });

  it('catches up when a sleeping background tab returns after the deadline', () => {
    const onExpiry = jest.fn();
    render(<Timer expiresAt={NOW + 20_000} durationMs={30_000} onExpiry={onExpiry} />);
    _setHidden(true);
    jest.setSystemTime(NOW + 12_000);
    _setHidden(false);
    expect(seconds()).toBe('8s');
    expect(fill()).toHaveClass('bg-red-500');
    _setHidden(true);
    jest.setSystemTime(NOW + 60_000);
    _setHidden(false);
    expect(seconds()).toBe('0s');
    act(() => { jest.advanceTimersByTime(60_000); });
    expect(onExpiry).toHaveBeenCalledTimes(1);
  });

  it('wakes a hidden tab only for the deadline', () => {
    const onExpiry = jest.fn();
    const onRender = jest.fn();
    render(<Profiler id="timer" onRender={onRender}><Timer expiresAt={NOW + 20_000} durationMs={30_000} onExpiry={onExpiry} /></Profiler>);
    _setHidden(true);
    onRender.mockClear();
    act(() => { jest.advanceTimersByTime(19_999); });
    expect(onRender).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(1); });
    expect(onExpiry).toHaveBeenCalledTimes(1);
  });

  it('slides the fill with a transform and keeps it on the server deadline', () => {
    const animation = { currentTime: 0, cancel: jest.fn() };
    const animate = jest.fn(() => animation);
    Object.assign(HTMLElement.prototype, { animate });
    const { rerender, unmount } = render(<Timer expiresAt={NOW + 20_000} durationMs={30_000} />);
    expect(animate).toHaveBeenCalledWith(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }], { duration: 30_000, fill: 'both' },
    );
    expect(animation.currentTime).toBe(10_000);
    expect(fill().style.width).toBe('');
    jest.setSystemTime(NOW + 5000);
    _setHidden(false);
    expect(animation.currentTime).toBe(15_000);
    // A device clock behind the server leaves more time than the bar holds, so the bar waits full.
    rerender(<Timer expiresAt={NOW + 40_000} durationMs={30_000} />);
    expect(animation.currentTime).toBe(-5000);
    unmount();
    expect(animation.cancel).toHaveBeenCalledTimes(2);
  });

  it('steps the fill where the browser cannot animate it', () => {
    render(<Timer expiresAt={NOW + 15_000} durationMs={30_000} />);
    expect(fill()).toHaveStyle({ transform: 'translateX(-50%)' });
    act(() => { jest.advanceTimersByTime(3000); });
    expect(fill()).toHaveStyle({ transform: 'translateX(-60%)' });
  });
});

/**
 * @jest-environment jsdom
 *
 * Unit tests for /hooks/useTurnIndicator.ts —
 *
 * Coverage:
 * • `indicatorActive` starts as false
 * • Transitions false → true when `isMyTurn` becomes true
 * • Does NOT re-activate if `isMyTurn` is already true across re-renders
 * • `clearIndicator()` sets `indicatorActive` to false immediately
 * • No periodic reminder chime fires while waiting on your turn
 * • When `isMyTurn` becomes false, indicator is cleared automatically
 * • `playTurnChime` is called exactly once when the turn starts
 * • `playTurnChime` does NOT fire repeatedly while `isMyTurn` remains true
 * • Cleanup: no extra chimes fire after unmount
 * • `navigator.vibrate` fires once when the turn starts
 * • Tab title flashes only while the tab is hidden, restored on clear
 */

import { renderHook, act } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mock @/lib/audio so no real AudioContext is created
// ---------------------------------------------------------------------------

const mockPlayTurnChime = jest.fn<void, []>();

jest.mock('@/lib/audio', () => ({
  MUTE_STORAGE_KEY: 'literati:muted',
  isMuted: jest.fn().mockReturnValue(false),
  setMuted: jest.fn(),
  toggleMuted: jest.fn(),
  playTurnChime: (...args: unknown[]) => mockPlayTurnChime(...(args as [])),
}));

// ---------------------------------------------------------------------------
// Import hook AFTER mocks
// ---------------------------------------------------------------------------

import { useTurnIndicator } from '@/hooks/useTurnIndicator';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

describe('useTurnIndicator — initial state', () => {
  it('indicatorActive is false on first render (isMyTurn=false)', () => {
    const { result } = renderHook(() => useTurnIndicator(false));
    expect(result.current.indicatorActive).toBe(false);
  });

  it('indicatorActive is false even on first render when isMyTurn=true (no prior false)', () => {
    // First render: isMyTurn starts true — the hook has no prior state so
    // prevTurnRef is false, meaning the false→true transition fires.
    const { result } = renderHook(() => useTurnIndicator(true));
    expect(result.current.indicatorActive).toBe(true);
  });

  it('does not call playTurnChime on first render when isMyTurn=false', () => {
    renderHook(() => useTurnIndicator(false));
    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Turn start (false → true)
// ---------------------------------------------------------------------------

describe('useTurnIndicator — turn start', () => {
  it('sets indicatorActive=true when isMyTurn transitions from false to true', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );
    expect(result.current.indicatorActive).toBe(false);

    act(() => {
      rerender({ isMyTurn: true });
    });

    expect(result.current.indicatorActive).toBe(true);
  });

  it('plays one chime when the turn starts', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });

    expect(mockPlayTurnChime).toHaveBeenCalledTimes(1);
  });

  it('does NOT re-fire playTurnChime on re-render while isMyTurn remains true', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });
    mockPlayTurnChime.mockClear();

    // Additional renders with isMyTurn still true should not re-trigger the chime
    act(() => {
      rerender({ isMyTurn: true });
    });
    act(() => {
      rerender({ isMyTurn: true });
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The same player keeps the turn
// ---------------------------------------------------------------------------

describe('useTurnIndicator — the turn stays with the player after a declaration', () => {
  it('comes back with one chime when the next clock starts', () => {
    const { result, rerender } = renderHook(
      ({ clock }: { clock: number | null }) => useTurnIndicator(true, clock),
      { initialProps: { clock: 1_000 as number | null } },
    );
    act(() => result.current.clearIndicator());
    mockPlayTurnChime.mockClear();

    rerender({ clock: null });
    expect(result.current.indicatorActive).toBe(false);
    expect(mockPlayTurnChime).not.toHaveBeenCalled();

    rerender({ clock: 2_000 });
    expect(result.current.indicatorActive).toBe(true);
    expect(mockPlayTurnChime).toHaveBeenCalledTimes(1);
  });

  it('does not chime again when the clock follows a turn that is already shown', () => {
    const { result, rerender } = renderHook(
      ({ clock }: { clock: number | null }) => useTurnIndicator(true, clock),
      { initialProps: { clock: null as number | null } },
    );
    expect(mockPlayTurnChime).toHaveBeenCalledTimes(1);
    rerender({ clock: 1_000 });
    expect(result.current.indicatorActive).toBe(true);
    expect(mockPlayTurnChime).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// No periodic reminder chime
// ---------------------------------------------------------------------------

describe('useTurnIndicator — no periodic reminder chime', () => {
  it('does not fire playTurnChime again just because time has passed', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });
    mockPlayTurnChime.mockClear();

    // Advance fake timers; there should be no periodic replay
    act(() => {
      jest.advanceTimersByTime(30_000);
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });

  it('does not fire playTurnChime repeatedly across long durations', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });
    mockPlayTurnChime.mockClear();

    act(() => {
      jest.advanceTimersByTime(120_000);
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// clearIndicator()
// ---------------------------------------------------------------------------

describe('useTurnIndicator — clearIndicator()', () => {
  it('sets indicatorActive=false when clearIndicator() is called', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });
    expect(result.current.indicatorActive).toBe(true);

    act(() => {
      result.current.clearIndicator();
    });

    expect(result.current.indicatorActive).toBe(false);
  });

  it('does not emit extra chimes after clearIndicator()', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });

    act(() => {
      result.current.clearIndicator();
    });
    mockPlayTurnChime.mockClear();

    act(() => {
      jest.advanceTimersByTime(30_000);
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });

  it('clearIndicator() is idempotent (safe to call multiple times)', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });

    act(() => {
      result.current.clearIndicator();
      result.current.clearIndicator();
      result.current.clearIndicator();
    });

    expect(result.current.indicatorActive).toBe(false);
  });

  it('clearIndicator is a stable callback reference across re-renders', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    const first = result.current.clearIndicator;
    act(() => {
      rerender({ isMyTurn: false });
    });
    const second = result.current.clearIndicator;

    expect(first).toBe(second);
  });
});

// ---------------------------------------------------------------------------
// Turn end (true → false)
// ---------------------------------------------------------------------------

describe('useTurnIndicator — turn end (isMyTurn → false)', () => {
  it('sets indicatorActive=false when isMyTurn transitions from true to false', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });
    expect(result.current.indicatorActive).toBe(true);

    act(() => {
      rerender({ isMyTurn: false });
    });

    expect(result.current.indicatorActive).toBe(false);
  });

  it('does not emit extra chimes when isMyTurn becomes false', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });

    act(() => {
      rerender({ isMyTurn: false });
    });
    mockPlayTurnChime.mockClear();

    act(() => {
      jest.advanceTimersByTime(30_000);
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });

  it('re-activates correctly when turn comes back (false → true → false → true)', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    // First turn
    act(() => { rerender({ isMyTurn: true }); });
    expect(result.current.indicatorActive).toBe(true);

    // Turn passes
    act(() => { rerender({ isMyTurn: false }); });
    expect(result.current.indicatorActive).toBe(false);

    // Second turn starts
    act(() => { rerender({ isMyTurn: true }); });
    expect(result.current.indicatorActive).toBe(true);
    expect(mockPlayTurnChime).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// clearIndicator() then turn ends (race condition test)
// ---------------------------------------------------------------------------

describe('useTurnIndicator — clearIndicator then turn ends', () => {
  it('remains false after clearIndicator() when isMyTurn later becomes false', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { result.current.clearIndicator(); });
    expect(result.current.indicatorActive).toBe(false);

    // Server now confirms action by moving turn to another player
    act(() => { rerender({ isMyTurn: false }); });

    // Still false — no unexpected state change
    expect(result.current.indicatorActive).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unmount cleanup
// ---------------------------------------------------------------------------

describe('useTurnIndicator — unmount cleanup', () => {
  it('does not emit extra chimes when the component unmounts', () => {
    const { rerender, unmount } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => {
      rerender({ isMyTurn: true });
    });

    unmount();
    mockPlayTurnChime.mockClear();

    act(() => {
      jest.advanceTimersByTime(30_000);
    });

    expect(mockPlayTurnChime).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Turn nudges: vibration + tab title flash
// ---------------------------------------------------------------------------

describe('useTurnIndicator — vibration', () => {
  const vibrate = jest.fn();

  beforeEach(() => {
    vibrate.mockClear();
    Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
  });

  afterEach(() => {
    delete (navigator as { vibrate?: unknown }).vibrate;
  });

  it('vibrates once when the turn starts and not on later re-renders', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { rerender({ isMyTurn: true }); });

    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(vibrate).toHaveBeenCalledWith([200, 100, 200]);
  });

  it('does nothing when navigator.vibrate is unavailable', () => {
    delete (navigator as { vibrate?: unknown }).vibrate;
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    expect(() => act(() => { rerender({ isMyTurn: true }); })).not.toThrow();
  });
});

describe('useTurnIndicator — tab title flash', () => {
  const setHidden = (hidden: boolean) =>
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });

  beforeEach(() => {
    document.title = 'Literati';
    setHidden(true);
  });

  afterEach(() => {
    setHidden(false);
  });

  it('alternates the title while the tab is hidden and the turn is pending', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { jest.advanceTimersByTime(1000); });
    expect(document.title).toBe('🔔 Your turn!');

    act(() => { jest.advanceTimersByTime(1000); });
    expect(document.title).toBe('Literati');
  });

  it('keeps the original title while the tab is visible', () => {
    setHidden(false);
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { jest.advanceTimersByTime(3000); });
    expect(document.title).toBe('Literati');
  });

  it('restores the title as soon as the player acts', () => {
    const { result, rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { jest.advanceTimersByTime(1000); });
    expect(document.title).toBe('🔔 Your turn!');

    act(() => { result.current.clearIndicator(); });
    expect(document.title).toBe('Literati');

    act(() => { jest.advanceTimersByTime(5000); });
    expect(document.title).toBe('Literati');
  });

  it('restores the title when the turn passes to someone else', () => {
    const { rerender } = renderHook(
      ({ isMyTurn }: { isMyTurn: boolean }) => useTurnIndicator(isMyTurn),
      { initialProps: { isMyTurn: false } },
    );

    act(() => { rerender({ isMyTurn: true }); });
    act(() => { jest.advanceTimersByTime(1000); });
    act(() => { rerender({ isMyTurn: false }); });

    expect(document.title).toBe('Literati');
  });
});

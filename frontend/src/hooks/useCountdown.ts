'use client';

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

function _secondsLeft(expiresAt: number) {
  return Math.ceil(Math.max(0, expiresAt - Date.now()) / 1000);
}

function _watchSeconds(expiresAt: number, onChange: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    clearTimeout(timer);
    const remaining = expiresAt - Date.now();
    // Browsers slow chained timers in hidden tabs to one a minute, so a hidden tab waits for the deadline itself.
    if (remaining > 0) timer = setTimeout(tick, document.hidden ? remaining : remaining % 1000 || 1000);
  }
  function tick() {
    onChange();
    schedule();
  }
  schedule();
  document.addEventListener('visibilitychange', tick);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', tick);
  };
}

export function useCountdown(expiresAt: number, durationMs: number, onExpiry?: () => void) {
  const subscribe = useCallback((onChange: () => void) => _watchSeconds(expiresAt, onChange), [expiresAt]);
  const readSeconds = () => _secondsLeft(expiresAt);
  const seconds = useSyncExternalStore(subscribe, readSeconds, readSeconds);
  const fillRef = useRef<HTMLDivElement>(null);
  const slide = useRef<Animation | null>(null);
  const expiredAt = useRef<number | null>(null);
  const expire = useEffectEvent(() => onExpiry?.());

  useEffect(() => {
    if (seconds > 0 || expiredAt.current === expiresAt) return;
    expiredAt.current = expiresAt;
    expire();
  }, [seconds, expiresAt]);

  useLayoutEffect(() => {
    const fill = fillRef.current;
    if (!fill?.animate || durationMs <= 0) return;
    const animation = fill.animate(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }], { duration: durationMs, fill: 'both' },
    );
    slide.current = animation;
    return () => {
      slide.current = null;
      animation.cancel();
    };
  }, [expiresAt, durationMs]);

  // The animation clock can stop while the device sleeps, so each second puts the bar back on the server deadline.
  useLayoutEffect(() => {
    if (slide.current) slide.current.currentTime = durationMs - Math.max(0, expiresAt - Date.now());
  }, [seconds, expiresAt, durationMs]);

  const filled = durationMs > 0 ? Math.min(100, seconds * 100_000 / durationMs) : 0;
  return { seconds, fillRef, fillStyle: { transform: `translateX(${filled - 100}%)` } };
}

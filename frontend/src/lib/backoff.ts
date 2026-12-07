const _BASE_DELAY_MS = 1000;

function _jitteredDelayMs(attempt: number, maxDelayMs: number): number {
  const cap = Math.min(_BASE_DELAY_MS * 2 ** attempt, maxDelayMs);
  return Math.round(cap * (0.5 + Math.random() / 2));
}

export function backoffDelayMs(attempt: number): number {
  return _jitteredDelayMs(attempt, 10_000);
}

export type SocketKind = 'lobby' | 'game';

export function socketBackoffDelayMs(attempt: number, kind: SocketKind): number {
  // Game seats expire after 45 seconds, so they need a shorter retry window.
  return _jitteredDelayMs(attempt, kind === 'game' ? 6_000 : 30_000);
}

export function createRetryTimer(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = 0;

  function clear() {
    clearTimeout(timer);
    timer = undefined;
  }

  function retryNow() {
    if (timer === undefined) return;
    clear();
    run();
  }

  function schedule(delay: number) {
    clear();
    dueAt = Date.now() + delay;
    timer = setTimeout(retryNow, delay);
  }

  function wake() {
    if (timer === undefined) return false;
    const delay = backoffDelayMs(0);
    // A network recovery can wake every tab at once. Shorten long waits but keep the spread.
    if (Date.now() + delay >= dueAt) return false;
    schedule(delay);
    return true;
  }

  return { schedule, retryNow, wake, clear };
}

export function retryWithBackoff(
  run: (signal: AbortSignal) => Promise<boolean>,
  options: { attemptTimeoutMs: number; maxAttempts?: number; onRetry?: () => void; onExhausted?: () => void },
): () => void {
  let failures = 0;
  let current: AbortController | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const retry = createRetryTimer(() => { void attempt(); });

  async function attempt() {
    const controller = new AbortController();
    current = controller;
    deadline = setTimeout(() => {
      controller.abort(new DOMException('Request timed out', 'TimeoutError'));
      settle(controller, false);
    }, options.attemptTimeoutMs);
    let done: boolean;
    try {
      done = await run(controller.signal);
    } catch {
      done = false;
    }
    settle(controller, done);
  }

  function settle(controller: AbortController, done: boolean) {
    // A timed-out or cancelled attempt may still settle later; only the current one counts.
    if (controller !== current) return;
    if (done) {
      stop();
      return;
    }
    if (options.maxAttempts !== undefined && failures + 1 >= options.maxAttempts) {
      stop();
      options.onExhausted?.();
      return;
    }
    clearTimeout(deadline);
    current = null;
    retry.schedule(backoffDelayMs(failures++));
    options.onRetry?.();
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') retry.wake();
  }

  function stop() {
    clearTimeout(deadline);
    retry.clear();
    current = null;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', retry.wake);
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', retry.wake);
  void attempt();

  return () => {
    current?.abort();
    stop();
  };
}

import { createRetryTimer, socketBackoffDelayMs, type SocketKind } from '@/lib/backoff';

export const ADMISSION_TIMEOUT_MS = 15_000;
export const HEARTBEAT_DEAD_MS = 35_000;
export const RESUME_STALE_MS = 20_000;

export type SocketStatus = 'connecting' | 'connected' | 'reconnecting' | 'error';
export type DropCause = 'close' | 'heartbeat';
export interface SocketDrop { closeCode: number | null; detectedBy: DropCause }
export interface ReconnectingSocketOptions {
  kind: SocketKind;
  getUrl: () => string;
  getInitialMessage?: () => object | null;
  onMessage: (msg: Record<string, unknown>) => void;
  onStatus: (status: SocketStatus, stop?: { code: number; reason: string }) => void;
  onDrop?: (drop: SocketDrop) => void;
  /** The server could not check the player before it first let them in. The socket tries again by itself. */
  onUnchecked?: () => void;
}
export interface ReconnectingSocket {
  send(payload: unknown): boolean;
  confirm(): void;
  retryNow(): void;
  retryWithNewCredentials(): void;
  close(): void;
}

const _SERVER_ERROR_CODE = 4500;
const _UNCHECKED_RETRY_MS = 3_000;

function _isStopCode(code: number): boolean {
  return code >= 4000 && code <= 4999 && code !== _SERVER_ERROR_CODE;
}

function _parse(data: unknown): Record<string, unknown> | null {
  try {
    const msg: unknown = JSON.parse(data as string);
    return typeof msg === 'object' && msg !== null ? (msg as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createReconnectingSocket(options: ReconnectingSocketOptions): ReconnectingSocket {
  const { kind, getUrl, onMessage, onStatus, onDrop, onUnchecked } = options;
  let current: WebSocket | null = null;
  let confirmed = false;
  let admitted = false;
  let armed = false;
  let lastMessageAt = 0;
  let failures = 0;
  let expedited = false;
  let status: SocketStatus | null = null;
  let stopped = false;
  let unauthorized = false;
  let handshakeUrl = '';
  const retry = createRetryTimer(connect);
  let admission: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  function setStatus(next: SocketStatus, stop?: { code: number; reason: string }) {
    if (next === status) return;
    status = next;
    onStatus(next, stop);
  }

  function connect() {
    let ws: WebSocket;
    try {
      unauthorized = false;
      handshakeUrl = getUrl();
      ws = new WebSocket(handshakeUrl);
    } catch {
      teardown();
      setStatus('error');
      return;
    }
    current = ws;
    const firstMessage = options.getInitialMessage?.();
    if (firstMessage) {
      ws.onopen = () => {
        if (current === ws) ws.send(JSON.stringify(firstMessage));
      };
    }
    // The server can send heartbeats before it finishes looking up the player's seat.
    admission = setTimeout(() => {
      detach()?.close(1000);
      _reconnect();
    }, ADMISSION_TIMEOUT_MS);
    ws.onmessage = (event: MessageEvent) => {
      if (ws === current) receive(event.data);
    };
    ws.onclose = (event: CloseEvent) => {
      if (ws !== current) return;
      detach();
      drop(event.code, event.reason, 'close');
    };
  }

  function receive(data: unknown) {
    lastMessageAt = Date.now();
    const msg = _parse(data);
    if (msg?.type === 'heartbeat') armed = true;
    if (armed) {
      clearTimeout(silence);
      silence = setTimeout(onSilence, HEARTBEAT_DEAD_MS);
    }
    if (!msg || msg.type === 'heartbeat') return;
    if (msg.type === 'closing') {
      const { code, reason = '' } = msg as { code: number; reason?: string };
      detach()?.close(1000);
      drop(code, reason, 'close');
      return;
    }
    onMessage(msg);
  }

  function onSilence() {
    detach()?.close(1000);
    drop(null, '', 'heartbeat');
  }

  // Detach before closing from our side, so the socket's own close handler sees a stale socket and ignores it.
  function detach(): WebSocket | null {
    const ws = current;
    current = null;
    armed = false;
    clearTimeout(admission);
    clearTimeout(silence);
    return ws;
  }

  function drop(code: number | null, reason: string, detectedBy: DropCause) {
    if (code === 4001) {
      confirmed = false;
      unauthorized = true;
      setStatus('error', { code, reason });
      retryWithNewCredentials();
      return;
    }
    if (code !== null && _isStopCode(code)) {
      teardown();
      setStatus('error', { code, reason });
      return;
    }
    const unchecked = code === _SERVER_ERROR_CODE && !admitted;
    if (unchecked) onUnchecked?.();
    _reconnect({ closeCode: code, detectedBy }, unchecked ? _UNCHECKED_RETRY_MS : undefined);
  }

  function _reconnect(drop?: SocketDrop, delay = socketBackoffDelayMs(failures++, kind)) {
    const wasConfirmed = confirmed;
    confirmed = false;
    if (wasConfirmed && drop) onDrop?.(drop);
    setStatus('reconnecting');
    // A callback above may have called close().
    if (stopped) return;
    retry.schedule(delay);
  }

  function retryWithNewCredentials() {
    if (stopped || !unauthorized || getUrl() === handshakeUrl) return;
    unauthorized = false;
    setStatus('connecting');
    if (!stopped) retry.schedule(socketBackoffDelayMs(failures++, kind));
  }

  function wake(event: Event) {
    if (current && armed && Date.now() - lastMessageAt > RESUME_STALE_MS) onSilence();
    else if (kind === 'lobby' && event.type === 'online' && !expedited) expedited = retry.wake();
    if (kind === 'game') retry.retryNow();
  }

  function onVisibilityChange(event: Event) {
    if (document.visibilityState === 'visible') wake(event);
  }

  function teardown() {
    stopped = true;
    retry.clear();
    clearTimeout(silence);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', wake);
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', wake);
  setStatus('connecting');
  connect();

  return {
    send(payload) {
      if (!confirmed || !current || current.readyState !== WebSocket.OPEN) return false;
      current.send(JSON.stringify(payload));
      return true;
    },
    confirm() {
      if (!current) return;
      clearTimeout(admission);
      confirmed = true;
      admitted = true;
      failures = 0;
      expedited = false;
      setStatus('connected');
    },
    retryNow: retry.retryNow,
    retryWithNewCredentials,
    close() {
      teardown();
      detach()?.close(1000);
    },
  };
}

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderHook, act } from '@testing-library/react';
import { useGameSocket } from '@/hooks/useGameSocket';

jest.mock('posthog-js', () => ({
  __esModule: true,
  default: { capture: jest.fn(), captureException: jest.fn() },
}));

jest.mock('@/lib/analytics', () => ({
  trackEvent: jest.fn(),
  trackGameInit: jest.fn(),
  trackGameOver: jest.fn(),
  trackSocketDropped: jest.fn(),
  reportPendingSocketDrop: jest.fn(),
  trackSocketRecovered: jest.fn(),
}));

jest.mock('@/lib/api', () => ({
  API_URL: 'http://localhost:3001',
}));

interface MockWsInstance {
  onopen: (() => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  close: jest.Mock;
  send: jest.Mock;
  readyState: number;
  url: string;
}

const wsInstances: MockWsInstance[] = [];

class MockWebSocket {
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = jest.fn((code?: number, reason?: string) => {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
  });
  send = jest.fn();
  readyState = MockWebSocket.CONNECTING;
  url: string;

  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  constructor(url: string) {
    this.url = url;
    wsInstances.push(this as unknown as MockWsInstance);
  }
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    writable: true,
  });
});

beforeEach(() => {
  jest.useFakeTimers();
  wsInstances.length = 0;
  // Reset, not clear: one test routes the analytics mocks to the real module.
  jest.resetAllMocks();
  localStorage.clear();
});

afterEach(() => {
  jest.useRealTimers();
});

interface Frame { recipient: number; phase: number; raw: string }
const replayDir = process.env.GAME_MESSAGE_REPLAY_DIR;
function _normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(_normalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .filter(([key, item]) => !['voiceEventId', 'serverTime', 'expiresAt', 'ts', 'roundId'].includes(key) && typeof item !== 'function')
    .map(([key, item]) => [key, _normalize(item)]));
}

(replayDir ? describe : describe.skip)('recorded base/head traffic through useGameSocket', () => {
  it.each([0, 1, 2, 3, 4, 5, 6])('preserves all exposed data after every command for recipient %s', recipient => {
    const _replay = (name: string) => {
      const frames: Frame[] = JSON.parse(readFileSync(path.join(replayDir!, name + '-traffic.json'), 'utf8'));
      const hook = renderHook(() => useGameSocket({ roomCode: 'METRIC', bearerToken: recipient === 6 ? null : 'offline',
        spectatorToken: recipient === 6 ? 'offline-spectator' : null }));
      let initialized = false;
      const snapshots: unknown[] = [];
      for (let phase = -1; phase < 68; phase++) {
        for (const frame of frames.filter(item => item.recipient === recipient && item.phase === phase)) {
          const message = JSON.parse(frame.raw);
          if (message.type === 'closing') continue;
          if (message.type.endsWith('_init') && initialized) {
            const previous = wsInstances.at(-1)!;
            act(() => {
              previous.readyState = MockWebSocket.CLOSED;
              previous.onclose?.({ code: 1006, reason: '' });
              jest.advanceTimersByTime(1000);
            });
          }
          const ws = wsInstances.at(-1)!;
          act(() => {
            if (ws.readyState !== MockWebSocket.OPEN) { ws.readyState = MockWebSocket.OPEN; ws.onopen?.(); }
            ws.onmessage?.({ data: frame.raw });
          });
          if (message.type.endsWith('_init')) initialized = true;
        }
        snapshots.push(_normalize(hook.result.current));
      }
      hook.unmount();
      return snapshots;
    };
    for (const name of ['head', 'head-compressed', 'mixed', 'previous-v1', 'previous-legacy']) {
      const base = _replay(name === 'previous-legacy' ? 'base-legacy' : 'base');
      const head = _replay(name);
      expect({ name, snapshots: head }).toEqual({ name, snapshots: base });
      expect(head).toHaveLength(69);
    }
  });
});

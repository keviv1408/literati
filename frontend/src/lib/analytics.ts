import posthog from 'posthog-js';
import type { CaptureResult, Properties } from 'posthog-js';
import type { DropCause, SocketDrop } from '@/lib/reconnectingSocket';
import type { PublicGameState } from '@/types/game';

const _SOCKET_DROPPED_KEY = 'literati:socket-dropped';
const _PAGE_FIELD = /(?:^|[$_])(?:url|pathname|referrer)$/i;
const _PRIVATE_PATH = /\/(room|game|profile)(?:\/|$)/i;
const _PUBLIC_PATH = /^\/(?:tutorial(?:\.html)?|settings(?:\.html)?|stats(?:\.html)?|privacy\.html|terms\.html|auth\/callback|avatar-preview)?\/?$/;
const _UNTRACKED_PATH = /^\/(?:safety|moderation)(?:\.html)?(?:[/?#]|$)/i;
const _URL_KEY = /url|href|referrer|filename/i;
const _URL_IN_TEXT = /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s?#'"`<>]*)[?#][^\s'"`<>]*/gi;

function _markerKey(roomCode: string): string {
  return `literati:game-counted:${roomCode}`;
}

function _capture(event: string, props: Properties): void {
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return;
  if (event === 'signin_started') {
    // OAuth leaves the page before the next batched upload.
    posthog.capture(event, props, { send_instantly: true, transport: 'sendBeacon' });
    return;
  }
  posthog.capture(event, props);
}

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function _pageLocation(value: string): string {
  if (value === '$direct' || value === '') return value;
  try {
    const absolute = /^https?:\/\//i.test(value);
    const url = new URL(value, 'https://localhost');
    const section = _PRIVATE_PATH.exec(url.pathname)?.[1]?.toLowerCase();
    let path = '/:path';
    if (section) path = section === 'profile' ? '/profile/:username' : `/${section}/:code`;
    else if (_PUBLIC_PATH.test(url.pathname)) path = url.pathname;
    return absolute ? url.origin + path : path;
  } catch {
    return '/:path';
  }
}

// Array elements take their array's key, so a list of URLs is cut like a single one.
function _redact(value: unknown, key: string): unknown {
  if (typeof value === 'string') {
    if (_PAGE_FIELD.test(key)) return _pageLocation(value);
    return _URL_KEY.test(key) ? value.split(/[?#]/, 1)[0] : value.replace(_URL_IN_TEXT, '$1');
  }
  if (Array.isArray(value)) return value.map((item) => _redact(item, key));
  if (_isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([k]) => !/(?:^|_)ph_keyword$/.test(k))
      .map(([k, v]) => [k, _redact(v, k)]));
  }
  return value;
}

function _stripUrls(props: Properties): Properties {
  return _redact(props, '') as Properties;
}

export function trackEvent(event: string, props: Properties = {}): void {
  try {
    _capture(event, props);
  } catch {
    // Tracking must never break the game.
  }
}

export function trackException(error: unknown): void {
  try {
    if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return;
    posthog.captureException(error);
  } catch {
    // Tracking must never break the app.
  }
}

export function trackGameInit(
  roomCode: string,
  status: PublicGameState['status'] | undefined,
  playerCount: number,
): void {
  try {
    const key = _markerKey(roomCode);
    // game_over can be missed (tab closed, reload onto a finished game), so a stale marker would hide a rematch.
    if (status !== 'active') {
      localStorage.removeItem(key);
      return;
    }
    // A reload replays game_init; the marker keeps it from counting twice.
    if (localStorage.getItem(key) !== null) return;
    localStorage.setItem(key, String(playerCount));
    _capture('game_started', { player_count: playerCount });
  } catch {
    // Tracking must never break the game.
  }
}

export function trackGameOver(roomCode: string): void {
  try {
    const key = _markerKey(roomCode);
    const stored = localStorage.getItem(key);
    if (stored === null) return;
    // Removing the marker lets a rematch in the same room count as a new game.
    localStorage.removeItem(key);
    _capture('game_finished', { player_count: Number(stored) });
  } catch {
    // Tracking must never break the game.
  }
}

// Builds the event from checked fields only, so nothing else in storage reaches PostHog.
function _droppedProps(stored: string): Properties | null {
  const parsed: unknown = JSON.parse(stored);
  // A bare number is a close code stored by an older build.
  const value = typeof parsed === 'number' ? { close_code: parsed, detected_by: 'close' } : parsed;
  if (!_isPlainObject(value)) return null;
  const { close_code: closeCode, detected_by: detectedBy } = value;
  if (detectedBy !== 'close' && detectedBy !== 'heartbeat') return null;
  if (closeCode === undefined) return { detected_by: detectedBy };
  return Number.isFinite(closeCode) ? { close_code: closeCode, detected_by: detectedBy } : null;
}

// The network may be down when a drop is counted, so it waits in storage for the next send.
export function trackSocketDropped(drop: SocketDrop): void {
  try {
    if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return;
    const stored = {
      ...(drop.closeCode !== null && { close_code: drop.closeCode }),
      detected_by: drop.detectedBy,
    };
    localStorage.setItem(_SOCKET_DROPPED_KEY, JSON.stringify(stored));
  } catch {
    // Tracking must never break the game.
  }
}

export function reportPendingSocketDrop(): void {
  try {
    const stored = localStorage.getItem(_SOCKET_DROPPED_KEY);
    if (stored === null) return;
    // Removing first means a failing capture cannot resend the drop on every load.
    localStorage.removeItem(_SOCKET_DROPPED_KEY);
    const props = _droppedProps(stored);
    if (props) _capture('game_socket_dropped', props);
  } catch {
    // Tracking must never break the app.
  }
}

export function trackSocketRecovered(secondsDown: number, detectedBy: DropCause): void {
  try {
    _capture('game_socket_recovered', { seconds_down: Math.round(secondsDown), detected_by: detectedBy });
  } catch {
    // Tracking must never break the game.
  }
}

function _isUntracked(event: CaptureResult): boolean {
  const { $current_url: url, $pathname: path } = event.properties;
  return [window.location.pathname, path, url].some(place =>
    typeof place === 'string' && _UNTRACKED_PATH.test(place.replace(/^https?:\/\/[^/?#]*/i, '')));
}

export function redactUrls(event: CaptureResult | null): CaptureResult | null {
  if (!event || _isUntracked(event)) return null;
  return {
    ...event,
    properties: _stripUrls(event.properties),
    ...(event.$set && { $set: _stripUrls(event.$set) }),
    ...(event.$set_once && { $set_once: _stripUrls(event.$set_once) }),
  };
}

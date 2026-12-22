/** @jest-environment node */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const origin = 'https://example.test';
const script = readFileSync(path.join(__dirname, '../../public/sw.js'), 'utf8');

function _worker() {
  const addEventListener = jest.fn();
  const cache = { match: jest.fn().mockResolvedValue(undefined), put: jest.fn().mockResolvedValue(undefined), addAll: jest.fn().mockResolvedValue(undefined) };
  const caches = {
    open: jest.fn().mockResolvedValue(cache),
    match: jest.fn(),
    keys: jest.fn(),
    delete: jest.fn(),
  };
  const fetch = jest.fn();
  runInNewContext(script, {
    URL, Response, caches, fetch,
    self: { location: { origin }, addEventListener, clients: { claim: jest.fn() }, skipWaiting: jest.fn() },
  });
  const listener = (type: string) => addEventListener.mock.calls.find(([name]) => name === type)![1];
  const request = (pathname: string, headers = new Headers(), mode = 'no-cors') => {
    const respondWith = jest.fn();
    listener('fetch')({
      request: { method: 'GET', url: new URL(pathname, origin).href, headers, mode }, respondWith, waitUntil: jest.fn(),
    });
    return respondWith.mock.calls[0]?.[0];
  };
  return { request, listener, cache, caches, fetch };
}

it('leaves router responses to the network and still handles hashed chunks', async () => {
  const { request, caches } = _worker();
  expect(request('/game/ROOM', new Headers({ RSC: '1' }))).toBeUndefined();
  expect(request('/game/ROOM?_rsc=abc')).toBeUndefined();
  caches.match.mockResolvedValue('chunk');
  expect(await request('/_next/static/chunks/abc123.js')).toBe('chunk');
});

it.each(['/sounds/voices/card.mp3', '/cards/ace.webp', '/creatures/cat.png'])(
  'uses the media cache for %s and skips the network on a hit', async (pathname) => {
    const { request, cache, caches, fetch } = _worker();
    const response = { status: 200, headers: new Headers(), clone: () => 'copy' };
    fetch.mockResolvedValue(response);
    expect(await request(pathname)).toBe(response);
    expect(cache.put).toHaveBeenCalledWith(expect.objectContaining({ url: origin + pathname }), 'copy');
    cache.match.mockResolvedValue('copy');
    expect(await request(pathname)).toBe('copy');
    expect(caches.open.mock.calls).toEqual([['literati-media-v1'], ['literati-media-v1']]);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it('passes range and cross-origin requests through', () => {
  const { request, caches, fetch } = _worker();
  expect(request('/sounds/song.mp3', new Headers({ Range: 'bytes=0-' }))).toBeUndefined();
  expect(request('https://example.test.cdn.invalid/sounds/song.mp3')).toBeUndefined();
  expect(caches.open).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([[206, true], [200, true], [204, false], [404, false]])(
  'forwards HTTP %s (Content-Range present: %s) without storing it', async (status, partial) => {
    const { request, cache, fetch } = _worker();
    const response = { status, headers: new Headers(partial ? { 'Content-Range': 'bytes 0-1/100' } : {}) };
    fetch.mockResolvedValue(response);
    expect(await request('/sounds/song.mp3')).toBe(response);
    expect(cache.put).not.toHaveBeenCalled();
  },
);

it('keeps the active UI and media caches during activation', async () => {
  const { listener, caches } = _worker();
  caches.keys.mockResolvedValue(['literati-v8', 'literati-v9', 'literati-media-v1', 'literati-media-v0']);
  const waitUntil = jest.fn();
  listener('activate')({ waitUntil });
  await waitUntil.mock.calls[0][0];
  expect(caches.delete.mock.calls).toEqual([['literati-v8'], ['literati-media-v0']]);
});

it('stores the offline page on install and never the home page, whose scripts it does not have', async () => {
  const { listener, cache } = _worker();
  const waitUntil = jest.fn();
  listener('install')({ waitUntil });
  await waitUntil.mock.calls[0][0];
  const [stored] = cache.addAll.mock.calls[0];
  expect(stored).toContain('/offline.html');
  expect(stored).not.toContain('/');
});

it.each(['/', '/room/ABCDEF', '/tutorial'])('shows the offline page when a visit to %s cannot reach the network', async pathname => {
  const { request, caches, cache, fetch } = _worker();
  const stored = async (key: string | { url: string }) => (typeof key === 'string' ? key : 'old page for ' + key.url);
  caches.match.mockImplementation(stored);
  cache.match.mockImplementation(stored);
  fetch.mockRejectedValue(new TypeError('Failed to fetch'));
  expect(await request(pathname, new Headers(), 'navigate')).toBe('/offline.html');
});

it.each(['/icons/icon-192x192.png', '/_next/image?url=%2Fa.png', '/manifest.json'])(
  'reports a network error for %s instead of answering with a page', async pathname => {
    const { request, caches, fetch } = _worker();
    caches.match.mockResolvedValue('offline page');
    fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await request(pathname)).toMatchObject({ type: 'error' });
  },
);

it('serves a stored icon while the network is down', async () => {
  const { request, cache, fetch } = _worker();
  cache.match.mockResolvedValue('icon');
  fetch.mockRejectedValue(new TypeError('Failed to fetch'));
  expect(await request('/icons/icon-192x192.png')).toBe('icon');
});

import type * as Analytics from '@/lib/analytics';

const UNSENT_KEY = 'literati:unsent-tracking';
const NOW = 1_800_000_000_000;
const posthog = { init: jest.fn(), capture: jest.fn(), captureException: jest.fn() };
let library: () => unknown;
let removeListeners: (() => void)[] = [];
const add = window.addEventListener.bind(window);

// Each call is a new page: fresh modules, with the same device storage.
async function _openPage({ loadLibrary = true } = {}) {
  removeListeners.forEach(remove => remove());
  removeListeners = [];
  jest.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject) => {
    add(type, listener);
    removeListeners.push(() => window.removeEventListener(type, listener));
  });
  jest.resetModules();
  jest.doMock('posthog-js', () => library());
  const analytics = jest.requireActual<typeof Analytics>('@/lib/analytics');
  const start = async () => {
    jest.requireActual('@/instrumentation-client');
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  if (loadLibrary) await start();
  return { ...analytics, start };
}

const leavePage = () => window.dispatchEvent(new Event('pagehide'));
const eventNames = () => posthog.capture.mock.calls.map(([name]) => name);

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask', 'nextTick'] });
  Object.values(posthog).forEach(mock => mock.mockReset());
  library = () => ({ __esModule: true, default: posthog });
  localStorage.clear();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test';
});

afterEach(() => {
  removeListeners.forEach(remove => remove());
  removeListeners = [];
  jest.restoreAllMocks();
  jest.useRealTimers();
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
});

it('never loads the library without a key', async () => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const load = jest.fn(library);
  library = load;
  const { trackEvent } = await _openPage();
  trackEvent('lobby_game_started');
  leavePage();
  expect(load).not.toHaveBeenCalled();
  expect(localStorage).toHaveLength(0);
});

it('sends events from before the library loaded, in order, at the time they happened', async () => {
  const page = await _openPage({ loadLibrary: false });
  page.trackEvent('lobby_game_started', { bot_count: 5 });
  jest.setSystemTime(NOW + 3000);
  page.trackEvent('rematch_vote_submitted', { vote: 'yes' });
  await page.start();
  page.trackEvent('invite_shared');
  expect(posthog.init).toHaveBeenCalledWith('phc_test', expect.objectContaining({ before_send: page.redactUrls }));
  expect(posthog.init.mock.invocationCallOrder[0]).toBeLessThan(posthog.capture.mock.invocationCallOrder[0]);
  expect(posthog.capture.mock.calls).toEqual([
    ['lobby_game_started', { bot_count: 5 }, { timestamp: new Date(NOW) }],
    ['rematch_vote_submitted', { vote: 'yes' }, { timestamp: new Date(NOW + 3000) }],
    ['invite_shared', {}],
  ]);
});

it('still sends a waiting sign-in at once by beacon', async () => {
  const page = await _openPage({ loadLibrary: false });
  page.trackEvent('signin_started');
  await page.start();
  expect(posthog.capture).toHaveBeenCalledWith('signin_started', {},
    { send_instantly: true, transport: 'sendBeacon', timestamp: new Date(NOW) });
});

it('sends a sign-in on the next page when the redirect came before the library', async () => {
  library = () => { throw new Error('ChunkLoadError'); };
  const first = await _openPage();
  first.trackEvent('signin_started');
  leavePage();
  expect(posthog.capture).not.toHaveBeenCalled();

  jest.setSystemTime(NOW + 20_000);
  library = () => ({ __esModule: true, default: posthog });
  await _openPage();
  expect(posthog.capture.mock.calls).toEqual([
    ['signin_started', {}, { send_instantly: true, transport: 'sendBeacon', timestamp: new Date(NOW) }],
  ]);
  expect(localStorage.getItem(UNSENT_KEY)).toBeNull();
  await _openPage();
  expect(posthog.capture).toHaveBeenCalledTimes(1);
});

it('stores nothing once the library has the events', async () => {
  const { trackEvent } = await _openPage();
  trackEvent('signin_started');
  leavePage();
  expect(eventNames()).toEqual(['signin_started']);
  expect(localStorage.getItem(UNSENT_KEY)).toBeNull();
});

it('reports errors from before the library loaded, and keeps them through a reload', async () => {
  library = () => { throw new Error('ChunkLoadError'); };
  const first = await _openPage();
  const crash = new TypeError('render failed');
  first.trackException(crash);
  window.dispatchEvent(new ErrorEvent('error', { error: new RangeError('script failed') }));
  window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('promise failed') }));
  leavePage();

  library = () => ({ __esModule: true, default: posthog });
  await _openPage();
  const sent = posthog.captureException.mock.calls.map(([error]) => error);
  expect(sent.map(error => [error.name, error.message])).toEqual([
    ['TypeError', 'render failed'], ['RangeError', 'script failed'], ['Error', 'promise failed'],
  ]);
  expect(sent[0]).toBeInstanceOf(Error);
  expect(sent[0].stack).toBe(crash.stack);
});

it('hands window errors over to the library once it is ready', async () => {
  await _openPage();
  window.dispatchEvent(new ErrorEvent('error', { error: new Error('late') }));
  expect(posthog.captureException).not.toHaveBeenCalled();
});

it.each(['nope', '{}', '[{"event":5,"props":{},"at":1},{"event":"x","props":"y","at":1},{"event":"x","props":{},"at":"z"},null]'])(
  'ignores stored events it cannot read: %s', async stored => {
    localStorage.setItem(UNSENT_KEY, stored);
    await _openPage();
    expect(posthog.capture).not.toHaveBeenCalled();
    expect(localStorage.getItem(UNSENT_KEY)).toBeNull();
  },
);

it('keeps a bounded backlog and never throws while the library is missing', async () => {
  library = () => { throw new Error('ChunkLoadError'); };
  const { trackEvent } = await _openPage();
  for (let i = 0; i < 500; i++) trackEvent('lobby_game_started', { i });
  leavePage();
  expect(JSON.parse(localStorage.getItem(UNSENT_KEY)!)).toHaveLength(50);
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  expect(() => { trackEvent('signin_started'); leavePage(); }).not.toThrow();
});

it('hands over only the latest events when the library takes very long', async () => {
  const page = await _openPage({ loadLibrary: false });
  for (let i = 0; i < 500; i++) page.trackEvent('lobby_game_started', { i });
  await page.start();
  expect(posthog.capture).toHaveBeenCalledTimes(50);
  expect(posthog.capture.mock.calls.at(-1)![1]).toEqual({ i: 499 });
});

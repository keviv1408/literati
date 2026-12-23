import { Component, type ReactNode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { metadata } from '@/app/moderation/layout';
import ModerationPage from '@/app/moderation/page';
import NotFoundPage from '@/components/NotFoundPage';
import { AccountProvider } from '@/contexts/AccountContext';
import { trackEvent, trackException } from '@/lib/analytics';
import type { Case, Queue, Report } from '@/lib/moderationApi';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn(), trackException: jest.fn() }));

let mockEmit: (event: string, session: unknown) => void;
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      onAuthStateChange: (listener: typeof mockEmit) => {
        mockEmit = listener;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ abortSignal: () => ({ single: () => new Promise(() => {}) }) }) }) }),
  }),
}));
jest.mock('next/navigation', () => ({
  notFound: jest.requireActual('next/navigation').notFound,
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: jest.fn() }),
}));

/** Does what Next.js does around every page. */
class NotFoundBoundary extends Component<{ children: ReactNode }, { missing: boolean }> {
  state = { missing: false };
  static getDerivedStateFromError(error: { digest?: string }) {
    if (error.digest !== 'NEXT_HTTP_ERROR_FALLBACK;404') throw error;
    return { missing: true };
  }
  render() { return this.state.missing ? <NotFoundPage /> : this.props.children; }
}

const AIKO = 'aaaaaaaa-0000-4000-8000-000000000001';
const SAM = 'aaaaaaaa-0000-4000-8000-000000000002';
const KEN = { playerId: 'aaaaaaaa-0000-4000-8000-000000000003', name: 'Ken', isGuest: true };
const LINE = 'bbbbbbbb-0000-4000-8000-000000000001';
const OTHER_LINE = 'bbbbbbbb-0000-4000-8000-000000000002';
const NOW = Date.parse('2026-12-23T14:00:00Z');
const ENDED = 'You are signed out';

const _account = (id: string, token = `${id}-token`) => ({ access_token: token, user: { id } });
const _report = (id: string, over: Partial<Report> = {}): Report => ({
  id, kind: 'other', reason: 'harassment', note: null, roomCode: 'ABC123', createdAt: '2026-12-23T09:00:00Z',
  status: 'open', closedAt: null, reporter: KEN, evidence: { name: 'Aiko' }, ...over,
});
const LINE_REPORT = _report('report-line', {
  kind: 'line', note: 'He keeps\nsaying it.',
  evidence: { name: 'Aiko', line: { lineId: LINE, text: 'Bad line', avatarId: 'avatar-1', outcome: 'given', audioUrl: 'https://clips.test/one.wav' } },
});
const VOICE_REPORT = _report('report-voice', {
  kind: 'voice', reason: 'threats', createdAt: '2026-12-23T11:00:00Z',
  evidence: { name: 'Aiko', voice: [
    { playerId: AIKO, name: 'Aiko', joinedAt: '2026-12-23T10:00:00Z', leftAt: '2026-12-23T10:20:00Z' },
    { isReporter: true, name: 'Ken', joinedAt: '2026-12-23T10:05:00Z', leftAt: null },
  ] },
});
const QUEUE: Queue = {
  alerts: { configured: true, lastError: null },
  players: [
    { playerId: AIKO, name: 'Aiko', isGuest: false, reports: [LINE_REPORT, VOICE_REPORT] },
    { playerId: SAM, name: 'Sam', isGuest: true, reports: [_report('report-sam', { createdAt: '2026-12-23T13:00:00Z', evidence: { name: 'Sam' } })] },
  ],
};
const CASE: Case = {
  playerId: AIKO, name: 'Aiko', isGuest: false, ageGroup: 'adult',
  names: [
    { name: 'Aiko', roomCode: 'ABC123', lastSeenAt: '2026-12-23T10:00:00Z' },
    { name: 'Old Aiko', roomCode: 'XYZ789', lastSeenAt: '2026-12-01T10:00:00Z' },
  ],
  lines: [
    { lineId: LINE, text: 'Bad line', avatarId: 'avatar-1', outcome: 'given', state: 'live', audioUrl: 'https://clips.test/one.wav' },
    { lineId: OTHER_LINE, text: 'Fine line', avatarId: 'avatar-1', outcome: 'denied', state: 'retired', audioUrl: 'https://clips.test/two.wav' },
  ],
  reports: [VOICE_REPORT, LINE_REPORT],
  restrictions: [],
  log: [{ logId: 'log-1', action: 'lines_off', note: 'First time', createdAt: '2026-11-03T14:02:00Z', moderator: 'Vivek', expiresAt: '2026-11-10T14:02:00Z' }],
};
const SAM_CASE: Case = {
  ...CASE, playerId: SAM, name: 'Sam', isGuest: true, ageGroup: null, names: [], lines: [], log: [], reports: QUEUE.players[1].reports,
};

type Answer = { status: number; body?: unknown };
type Reply = Answer | (() => Promise<Answer>);
let calls: { path: string; token: string | null; body: Record<string, unknown> | undefined }[];
let replies: Record<string, Reply>;
const _calls = (path: string) => calls.filter(call => call.path === `/api/moderation/${path}`);
const _ok = (body: unknown): Answer => ({ status: 200, body });

class FakeAudio {
  static made: FakeAudio[] = [];
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = jest.fn();
  play = jest.fn(async () => {});
  constructor(public src: string) { FakeAudio.made.push(this); }
}

const originalFetch = global.fetch;
const originalAudio = global.Audio;
const _view = () => render(<AccountProvider><NotFoundBoundary><ModerationPage /></NotFoundBoundary></AccountProvider>);
const _emit = (session: unknown) => act(async () => { mockEmit(session ? 'SIGNED_IN' : 'SIGNED_OUT', session); });
async function _open(session: unknown = _account('vivek')) {
  const view = _view();
  await _emit(session);
  return view;
}
const _press = (name: string | RegExp, scope: Pick<typeof screen, 'getByRole'> = screen) =>
  act(async () => { fireEvent.click(scope.getByRole('button', { name })); });
const _note = () => screen.getByRole('textbox', { name: /Note for the log/ });
const _type = (text: string) => fireEvent.change(_note(), { target: { value: text } });
const _dialog = () => within(screen.getByRole('dialog'));
async function _openCase(name = 'Aiko') {
  const view = await _open();
  await _press(name);
  return view;
}
async function _askToSuspend(note = 'Threats in voice') {
  await _press('Suspend');
  fireEvent.click(_dialog().getByRole('radio', { name: '7 days' }));
  _type(note);
}

function _expectMaybeSaved(message: HTMLElement) {
  expect(message).toHaveTextContent(/may have been saved/);
  expect(message).not.toHaveTextContent('This try saved nothing');
}
/** An answer that comes when the test says so. */
function _later() {
  let resolve: (value: Answer) => void;
  const reply = () => new Promise<Answer>(done => { resolve = done; });
  return { reply, answer: (value: Answer) => act(async () => { resolve(value); }) };
}
function _leave(unmount: () => void) {
  window.history.replaceState(null, '', '/');
  unmount();
  act(() => { jest.runOnlyPendingTimers(); });
  window.history.replaceState(null, '', '/moderation');
}
async function _suspendLater() {
  await _askToSuspend();
  const { reply, answer } = _later();
  replies.actions = reply;
  await _press('Suspend', _dialog());
  return answer;
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  window.history.replaceState(null, '', '/moderation');
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  AbortSignal.timeout ??= () => new AbortController().signal;
  FakeAudio.made = [];
  global.Audio = FakeAudio as unknown as typeof Audio;
  calls = [];
  replies = { queue: _ok(QUEUE), case: _ok(CASE), actions: _ok({ logId: 'log-2', pending: [] }), search: _ok({ players: [] }) };
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push({
      path, token: new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? null,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const reply = replies[path.replace('/api/moderation/', '')];
    const { status, body } = typeof reply === 'function' ? await reply() : reply;
    return { ok: status < 400, status, json: async () => body };
  }) as unknown as typeof fetch;
});
afterEach(() => {
  // Leaving the address is what ends a visit.
  window.history.replaceState(null, '', '/');
  act(() => { jest.runOnlyPendingTimers(); });
  jest.useRealTimers();
  global.fetch = originalFetch;
  global.Audio = originalAudio;
  jest.restoreAllMocks();
});

describe('for everyone else', () => {
  const _missingPage = () => {
    const { container, unmount } = render(<NotFoundPage />);
    const html = container.innerHTML;
    unmount();
    return html;
  };
  beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });

  it.each([404, 401])('is the normal missing page after a %i, and nothing else', async status => {
    const missing = _missingPage();
    replies.queue = { status, body: { error: 'Not found' } };
    const { container } = await _open();
    expect(container.innerHTML).toBe(missing);
  });

  it('is the normal missing page without a session, and asks the server nothing', async () => {
    const missing = _missingPage();
    const { container } = await _open(null);
    expect(container.innerHTML).toBe(missing);
    expect(calls).toEqual([]);
  });

  it('shows no word and no status while the first answer is on its way', async () => {
    replies.queue = () => new Promise(() => {});
    const { container } = _view();
    expect(container.textContent).toBe('');
    await _emit(_account('someone'));
    expect(container.textContent).toBe('');
    expect(container.querySelector('[role], [aria-busy], [aria-label]')).toBeNull();
  });

  it('names nothing when the first answer fails, and can be asked again', async () => {
    replies.queue = { status: 503, body: { error: 'x', code: 'safety_unavailable' } };
    const { container } = await _open();
    expect(container.textContent).toBe('Something Went WrongTry Again');
    replies.queue = _ok(QUEUE);
    await _press('Try Again');
    expect(screen.getByRole('heading', { name: 'Player reports' })).toBeInTheDocument();
  });

  it('says only that it must not be indexed', () => {
    expect(metadata).toEqual({ robots: { index: false, follow: false } });
  });
});

describe('queue', () => {
  it('lists the players and their reports in the order of the server', async () => {
    await _open();
    const _rows = () => within(screen.getByRole('region', { name: '2 people waiting' }))
      .getAllByRole('heading', { level: 3 }).map(heading => heading.closest('li')!);
    const [first, second] = _rows();
    expect(first).toHaveTextContent('Aiko (account)');
    expect(first).toHaveTextContent('2 reports, oldest 5 hours ago');
    expect(first).toHaveTextContent(/Custom line: Harassment.*Voice: Threats/);
    expect(second).toHaveTextContent('Sam (guest)');
    expect(second).toHaveTextContent('1 report, oldest 1 hour ago');
    expect(document.title).toBe('Player reports');
    replies.queue = _ok({ ...QUEUE, players: [...QUEUE.players].reverse() });
    await _press('Refresh');
    expect(_rows()[0]).toHaveTextContent('Sam (guest)');
  });

  it('warns when alert emails are off, and when the last one failed', async () => {
    replies.queue = _ok({ players: [], alerts: { configured: false, lastError: null } });
    await _open();
    expect(screen.getByText('Nobody is waiting')).toBeInTheDocument();
    expect(screen.getByText(/Alert emails are off/)).toBeInTheDocument();
    replies.queue = _ok({ players: [], alerts: { configured: true, lastError: 'Resend answered 403' } });
    await _press('Refresh');
    expect(screen.queryByText(/Alert emails are off/)).not.toBeInTheDocument();
    expect(screen.getByText(/The last alert email was not sent/)).toHaveTextContent('Resend answered 403');
  });

  it('keeps the list when a refresh fails', async () => {
    await _open();
    replies.queue = { status: 500 };
    await _press('Refresh');
    expect(screen.getByRole('alert')).toHaveTextContent('The list could not be loaded again.');
    expect(screen.getByRole('button', { name: 'Aiko' })).toBeInTheDocument();
  });

  it('says when the list is loading and when it is new', async () => {
    await _open();
    const { reply, answer } = _later();
    replies.queue = reply;
    await _press('Refresh');
    await _press('Refresh');
    const status = within(screen.getByRole('region', { name: '2 people waiting' })).getByRole('status');
    expect(status).toHaveTextContent('Loading the list');
    expect(_calls('queue')).toHaveLength(2);
    jest.setSystemTime(NOW + 5 * 60_000);
    await answer(_ok(QUEUE));
    expect(status).toHaveTextContent('Loaded 23 Dec 2026, 14:05 UTC');
  });

  it('shows only the answer to the newest search', async () => {
    await _open();
    const finder = within(screen.getByRole('region', { name: 'Find a player' }));
    const status = finder.getByRole('status');
    const _search = async (name: string) => {
      const { reply, answer } = _later();
      replies.search = reply;
      fireEvent.change(finder.getByRole('textbox'), { target: { value: name } });
      await _press('Search');
      return () => answer(_ok({ players: [{ ...KEN, name }] }));
    };
    const _answerKen = await _search('Ken');
    expect(status).toHaveTextContent('Searching');
    const _answerZoe = await _search('Zoe');
    await _answerZoe();
    await _answerKen();
    expect(finder.getByRole('button', { name: 'Zoe' })).toBeInTheDocument();
    expect(finder.queryByRole('button', { name: 'Ken' })).not.toBeInTheDocument();
    expect(status).toHaveTextContent('1 player found.');
    await _search('Ada');
    expect(finder.queryByRole('button', { name: 'Zoe' })).not.toBeInTheDocument();
    expect(status).toHaveTextContent('Searching');
  });

  it('finds a player by exact name or by ID, never through the address', async () => {
    replies.search = _ok({ players: [KEN] });
    await _open();
    const field = screen.getByRole('textbox', { name: 'Exact name or player ID' });
    fireEvent.change(field, { target: { value: ' Ken ' } });
    await _press('Search');
    expect(_calls('search')[0].body).toEqual({ name: 'Ken' });
    fireEvent.change(field, { target: { value: KEN.playerId.toUpperCase() } });
    await _press('Search');
    expect(_calls('search')[1].body).toEqual({ playerId: KEN.playerId });
    replies.case = _ok({ ...SAM_CASE, ...KEN });
    await _press('Ken');
    expect(_calls('case')[0].body).toEqual({ playerId: KEN.playerId });
    expect(window.location.href).not.toContain(KEN.playerId);
    expect(calls.every(({ path }) => /^\/api\/moderation\/(queue|search|case)$/.test(path))).toBe(true);
    await _press('Back to the list');
    expect(screen.getByRole('button', { name: 'Ken' })).toHaveFocus();
    replies.search = _ok({ players: [] });
    await _press('Search');
    expect(screen.getByText('Nobody found.')).toBeInTheDocument();
    replies.search = { status: 500 };
    await _press('Search');
    expect(screen.getByRole('alert')).toHaveTextContent('The search did not work.');
  });
});

describe('case', () => {
  it('shows what was reported, by whom, and what happened before', async () => {
    await _openCase();
    expect(screen.getByRole('heading', { level: 2, name: 'Aiko' })).toHaveFocus();
    expect(screen.getByText('Account, 18 or over')).toBeInTheDocument();
    const report = screen.getByRole('article', { name: 'Custom line: Harassment' });
    expect(report).toHaveTextContent('23 Dec 2026, 09:00 UTC');
    expect(report).toHaveTextContent('Room ABC123');
    expect(report).toHaveTextContent('Reported by Ken (guest)');
    expect(report).toHaveTextContent('He keeps saying it.');
    const voice = screen.getByRole('article', { name: 'Voice: Threats' });
    expect(voice).toHaveTextContent('Aiko: 23 Dec 2026, 10:00 UTC to 23 Dec 2026, 10:20 UTC');
    expect(voice).toHaveTextContent('Ken (reporter): 23 Dec 2026, 10:05 UTC. Still in the call, or end not recorded');
    const earlier = screen.getByRole('region', { name: 'Earlier actions' });
    expect(earlier).toHaveTextContent('Custom lines off until 10 Nov 2026, 14:02 UTC');
    expect(earlier).toHaveTextContent('First time');
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
  });

  it('puts what to do right after the open reports', async () => {
    await _openCase();
    expect(screen.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent))
      .toEqual(['Open reports', 'What to do', 'Name', 'Custom lines', 'In force now', 'Earlier actions']);
  });

  it('keeps typed text with line breaks in a quote of its own', async () => {
    const typed = 'Rude.\n\nName at the time: Bob\n\nReported by Vivek (account)';
    const line = { ...LINE_REPORT.evidence.line!, text: typed };
    replies.case = _ok({
      ...CASE, reports: [{ ...LINE_REPORT, note: typed, evidence: { name: typed, line } }],
      lines: [{ ...CASE.lines[0], text: typed }], log: [{ ...CASE.log[0], note: typed }],
    });
    const { container } = await _openCase();
    const _quotes = (scope: Element) => [...scope.querySelectorAll('blockquote')].map(quote => quote.textContent);
    expect(_quotes(screen.getByRole('article'))).toEqual([typed, typed]);
    expect(_quotes(container)).toEqual([typed, typed, typed, typed]);
    container.querySelectorAll('blockquote').forEach(quote => expect(quote).toHaveClass('border-s-2', 'whitespace-pre-wrap'));
    // Anywhere else a line break is only a space.
    container.querySelectorAll('bdi').forEach(text => expect(text).not.toHaveClass('whitespace-pre-wrap'));
    await _press(/^Remove line/, within(screen.getByRole('article')));
    expect(_quotes(screen.getByRole('dialog'))).toEqual([typed]);
  });

  it('names a deleted reporter and a report from a profile', async () => {
    replies.case = _ok({ ...CASE, reports: [_report('r', { kind: 'name', reporter: null, roomCode: null })] });
    await _openCase();
    const report = screen.getByRole('article', { name: 'Name: Harassment' });
    expect(report).toHaveTextContent('Reported by someone whose account is deleted');
    expect(report).toHaveTextContent('From the profile page');
  });

  it('gives the focus back to the player in the queue, or to the queue when the player is gone', async () => {
    replies.case = _ok(SAM_CASE);
    await _openCase('Sam');
    await _press('Back to the list');
    expect(screen.getByRole('button', { name: 'Sam' })).toHaveFocus();
    await _press('Sam');
    replies.queue = _ok({ ...QUEUE, players: QUEUE.players.slice(0, 1) });
    await _press('Dismiss');
    _type('Nothing wrong');
    await _press('Dismiss 1 report', _dialog());
    await _press('Back to the list');
    expect(screen.queryByRole('button', { name: 'Sam' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '1 person waiting' })).toHaveFocus();
  });

  it('shows typed text as text, apart from the words around it', async () => {
    const typed = '<img src=x onerror=alert(1)>\u202e';
    const link = 'https://bad.test <b>x</b>';
    const evidence = { name: typed, line: { ...LINE_REPORT.evidence.line!, text: link }, voice: [{ name: typed, joinedAt: '2026-12-23T10:00:00Z', leftAt: null }] };
    const hostile = { ...LINE_REPORT, note: typed, evidence, reporter: { ...KEN, name: typed } };
    replies.queue = _ok({ ...QUEUE, players: [{ ...QUEUE.players[0], name: typed, reports: [hostile] }] });
    replies.case = _ok({
      ...CASE, name: typed, reports: [hostile], names: [{ ...CASE.names[0], name: typed }],
      lines: [{ ...CASE.lines[0], text: link }],
      restrictions: [{ id: 'r1', kind: 'name', nameKey: 'imgsrcx', name: typed, expiresAt: null, createdAt: '2026-12-01T00:00:00Z' }],
      log: [{ ...CASE.log[0], note: typed, moderator: typed }],
    });
    const { container } = await _open();
    const _expectIsolated = (atLeast: number) => {
      expect(container.querySelector('img, b, a[href*="bad.test"]')).toBeNull();
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let found = 0;
      while (walker.nextNode()) {
        const { data, parentElement } = walker.currentNode as Text;
        if (!/onerror|bad\.test/.test(data)) continue;
        found += 1;
        expect(parentElement!.closest('bdi')).not.toBeNull();
      }
      expect(found).toBeGreaterThanOrEqual(atLeast);
      container.querySelectorAll('[aria-label], [title], [alt]').forEach(element => {
        expect(`${element.getAttribute('aria-label')}${element.getAttribute('title')}${element.getAttribute('alt')}`).not.toContain('onerror');
      });
    };
    _expectIsolated(1);
    await _press(/onerror/);
    _expectIsolated(9);
    await _press(/^Remove name/);
    _type('A note');
    replies.actions = _ok({ logId: 'log-2', pending: ['policy'] });
    _expectIsolated(10);
    await _press('Remove name', _dialog());
    _expectIsolated(11);
  });

  it('plays a clip only after a press, one at a time, and stops when the case closes', async () => {
    const { container } = await _openCase();
    expect(FakeAudio.made).toEqual([]);
    expect(container.querySelector('audio')).toBeNull();
    const lines = within(screen.getByRole('region', { name: 'Custom lines' }));
    await _press('Play Bad line', lines);
    await _press('Play Fine line', lines);
    const [one, two] = FakeAudio.made;
    expect([one.src, two.src]).toEqual(['https://clips.test/one.wav', 'https://clips.test/two.wav']);
    expect(one.pause).toHaveBeenCalled();
    expect(two.pause).not.toHaveBeenCalled();
    expect(lines.getByRole('button', { name: 'Stop Fine line' })).toBeInTheDocument();
    await _press('Back to the list');
    expect(two.pause).toHaveBeenCalled();
  });

  it('stops a clip before a question, and says when one does not play', async () => {
    await _openCase();
    const lines = within(screen.getByRole('region', { name: 'Custom lines' }));
    await _press('Play Bad line', lines);
    await _press('Dismiss');
    expect(FakeAudio.made[0].pause).toHaveBeenCalled();
    await _press('Cancel', _dialog());
    await _press('Play Bad line', lines);
    act(() => FakeAudio.made[1].onerror!());
    expect(lines.getByRole('alert')).toHaveTextContent('This clip does not play.');
    expect(lines.getByRole('button', { name: 'Play Bad line' })).toBeInTheDocument();
  });

  it('offers no clip and no removal for a line that is already removed', async () => {
    replies.case = _ok({ ...CASE, lines: [{ ...CASE.lines[0], state: 'removed', audioUrl: null }] });
    await _openCase();
    expect(screen.queryByRole('button', { name: /Play|Remove line/ })).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Custom line: Harassment' })).toHaveTextContent('Removed');
  });

  it('shows and lifts each restriction, also two of one kind', async () => {
    replies.case = _ok({ ...CASE, restrictions: [
      { id: 'voice-7', kind: 'voice', nameKey: null, name: null, expiresAt: '2026-12-30T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' },
      { id: 'voice-ever', kind: 'voice', nameKey: null, name: null, expiresAt: null, createdAt: '2026-12-20T14:00:00Z' },
    ] });
    await _openCase();
    const active = within(screen.getByRole('region', { name: 'In force now' }));
    const [week, ever] = active.getAllByRole('listitem');
    expect(week).toHaveTextContent('Voice off until 30 Dec 2026, 14:00 UTC');
    expect(ever).toHaveTextContent('Voice off until someone lifts it');
    await _press(/^Lift/, within(ever));
    expect(screen.getByRole('dialog')).toHaveTextContent('Nothing changes yet, because 1 other restriction of this kind stays in force.');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('can join voice again');
    expect(_dialog().queryByRole('checkbox')).not.toBeInTheDocument();
    _type('Appeal accepted');
    await _press('Lift', _dialog());
    expect(_calls('actions')[0].body).toEqual({ playerId: AIKO, action: 'lift', note: 'Appeal accepted', restrictionId: 'voice-ever' });
  });

  it('shows the age group and a guest where they matter, and clears only the age of an account', async () => {
    replies.case = _ok({ ...CASE, ageGroup: '13_to_17', restrictions: [
      { id: 'voice', kind: 'voice', nameKey: null, name: null, expiresAt: null, createdAt: '2026-12-20T14:00:00Z' },
    ] });
    await _openCase();
    expect(screen.getByText('Account, 13 to 17')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear age answer' })).toBeInTheDocument();
    await _press('Voice off');
    expect(screen.getByRole('dialog')).toHaveTextContent('Aiko is 13 to 17, so voice and custom lines are off anyway.');
    await _press('Cancel', _dialog());
    await _press(/^Lift/);
    expect(screen.getByRole('dialog')).toHaveTextContent('Aiko is 13 to 17, so voice and custom lines are off anyway.');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('can join voice again');
    await _press('Cancel', _dialog());
    replies.case = _ok(SAM_CASE);
    await _press('Back to the list');
    await _press('Sam');
    expect(screen.getByText('Guest, age not saved')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear age answer' })).not.toBeInTheDocument();
    await _press('Suspend');
    expect(screen.getByRole('dialog')).toHaveTextContent('Sam is a guest.');
  });

  it.each([
    ['Bad Näme', 'as it was typed'],
    [null, 'by its key when no room has it anymore'],
  ])('shows the removed name %s (%s)', async name => {
    replies.case = _ok({ ...CASE, restrictions: [{ id: 'r1', kind: 'name', nameKey: 'badname', name, expiresAt: null, createdAt: '2026-12-01T00:00:00Z' }] });
    await _openCase();
    const words = `Name removed: ${name ?? 'badname'}`;
    const row = within(screen.getByRole('region', { name: 'In force now' })).getByRole('listitem');
    expect(row).toHaveTextContent(words);
    await _press(/^Lift/, within(row));
    expect(screen.getByRole('dialog')).toHaveTextContent(words);
  });

  it('says who was in the call only when somebody was', async () => {
    replies.case = _ok({ ...CASE, reports: [VOICE_REPORT, { ...VOICE_REPORT, id: 'no-call', evidence: { name: 'Aiko', voice: [] } }] });
    await _openCase();
    const [withCall, withoutCall] = screen.getAllByRole('article');
    expect(withCall).toHaveTextContent('In the call:');
    expect(withoutCall).not.toHaveTextContent('In the call:');
  });

  describe('says what lifting does not change', () => {
    const _restriction = (kind: 'voice' | 'lines' | 'suspended' | 'name') =>
      ({ id: kind, kind, nameKey: kind === 'name' ? 'badname' : null, name: null, expiresAt: null, createdAt: '2026-12-20T14:00:00Z' });

    it.each<[string, Partial<Case>, string, string]>([
      ['voice while suspended', { restrictions: [_restriction('voice'), _restriction('suspended')] },
        'Aiko is suspended, so voice and custom lines are off anyway.', 'can join voice again'],
      ['lines while suspended', { restrictions: [_restriction('lines'), _restriction('suspended')] },
        'Aiko is suspended, so voice and custom lines are off anyway.', 'can use custom lines again'],
      ['voice without an age answer', { ageGroup: null, restrictions: [_restriction('voice')] },
        'Aiko has no age answer yet.', 'can join voice again'],
      ['lines without an age answer', { ageGroup: null, restrictions: [_restriction('lines')] },
        'Aiko has no age answer yet.', 'can use custom lines again'],
      ['a suspension without an age answer', { ageGroup: null, restrictions: [_restriction('suspended')] },
        'Aiko has no age answer yet.', 'can join new rooms again'],
      ['the name of a teen', { ageGroup: '13_to_17', restrictions: [_restriction('name')] },
        'Aiko is 13 to 17 and gets app-made names only.', 'can use the removed name again'],
    ])('%s', async (_label, over, truth, promise) => {
      replies.case = _ok({ ...CASE, ...over });
      await _openCase();
      await _press(/^Lift/, within(within(screen.getByRole('region', { name: 'In force now' })).getAllByRole('listitem')[0]));
      expect(screen.getByRole('dialog')).toHaveTextContent(truth);
      expect(screen.getByRole('dialog')).not.toHaveTextContent(promise);
    });

    it.each(['Voice off', 'Lines off'])('and %s promises a suspended player no game', async action => {
      replies.case = _ok({ ...CASE, restrictions: [_restriction('suspended')] });
      await _openCase();
      await _press(action);
      expect(screen.getByRole('dialog')).toHaveTextContent('This alone does not stop them from playing.');
      expect(screen.getByRole('dialog')).not.toHaveTextContent('can still play');
    });

    it('and promises it only when nothing else is in the way', async () => {
      replies.case = _ok({ ...CASE, restrictions: [_restriction('voice'), _restriction('lines')] });
      await _openCase();
      await _press(/^Lift Voice off/);
      expect(screen.getByRole('dialog')).toHaveTextContent('Aiko can join voice again.');
      await _press('Cancel', _dialog());
      await _press('Back to the list');
      replies.case = _ok({ ...SAM_CASE, restrictions: [_restriction('voice')] });
      await _press('Sam');
      await _press(/^Lift Voice off/);
      expect(screen.getByRole('dialog')).toHaveTextContent('Sam can join voice again. This works only from 18, and this page does not know the age of a guest.');
    });
  });

  it('says that a cleared age answer can come back from the device', async () => {
    await _openCase();
    await _press('Clear age answer');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('From now on this account counts as “no answer”: no new seat, no voice, no custom lines and an app-made name.');
    expect(dialog).toHaveTextContent('When Aiko next opens the app or joins a room, the account takes the answer saved on that device without asking. The app asks only if there is none.');
    expect(dialog).toHaveTextContent('If that device answered under 13 less than 24 hours ago, the app neither asks nor lets them in until the 24 hours are over.');
  });

  it('ignores a late answer about a player who is no longer open', async () => {
    let answer: (value: Answer) => void = () => {};
    replies.case = () => new Promise(resolve => { answer = resolve; });
    await _openCase();
    await _press('Back to the list');
    replies.case = _ok(SAM_CASE);
    await _press('Sam');
    await act(async () => { answer(_ok(CASE)); });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Sam');
    expect(screen.queryByText('Bad line')).not.toBeInTheDocument();
  });

  it('tells a player without a record from a lost sign-in', async () => {
    replies.case = { status: 404 };
    await _openCase();
    expect(screen.getByRole('alert')).toHaveTextContent('There is no record of this player any more.');
    replies.queue = { status: 404 };
    await _press('Back to the list');
    await _press('Aiko');
    expect(screen.getByText(ENDED, { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/no record/)).not.toBeInTheDocument();
  });
});

describe('actions', () => {
  it('cannot be sent without a note', async () => {
    await _openCase();
    await _press('Dismiss');
    expect(_dialog().getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const send = _dialog().getByRole('button', { name: 'Dismiss 2 reports' });
    expect(send).toBeDisabled();
    _type('   ');
    expect(send).toBeDisabled();
    _type('Not against the rules');
    expect(send).toBeEnabled();
    _dialog().getAllByRole('checkbox').forEach(box => fireEvent.click(box));
    expect(_dialog().getByRole('button', { name: 'Dismiss 0 reports' })).toBeDisabled();
  });

  it('suspends for 1, 7 or 30 days or until lifted, and says what that means', async () => {
    await _openCase();
    await _press('Suspend');
    expect(_dialog().getAllByRole('radio').map(radio => radio.closest('label')!.textContent)).toEqual(['1 day', '7 days', '30 days', 'Until lifted']);
    _type(' Threats in voice ');
    const send = _dialog().getByRole('button', { name: 'Suspend' });
    expect(send).toBeDisabled();
    fireEvent.click(_dialog().getByRole('radio', { name: '7 days' }));
    expect(screen.getByRole('dialog')).toHaveTextContent("Aiko can't take a seat in any room for 7 days.");
    expect(screen.getByRole('dialog')).toHaveTextContent('a bot takes that seat for good');
    fireEvent.click(_dialog().getByRole('radio', { name: 'Until lifted' }));
    expect(screen.getByRole('dialog')).toHaveTextContent("Aiko can't take a seat in any room until someone lifts it.");
    _dialog().getAllByRole('checkbox').forEach(box => expect(box).toBeChecked());
    fireEvent.click(_dialog().getByRole('checkbox', { name: /Custom line/ }));
    expect(screen.getByRole('dialog')).toHaveTextContent('This closes 1 report.');
    await act(async () => { fireEvent.click(send); });
    expect(_calls('actions').map(call => call.body)).toEqual([
      { playerId: AIKO, action: 'suspend', note: 'Threats in voice', days: null, reportIds: ['report-voice'] },
    ]);
  });

  it('is sent once after two fast presses, and then shows the new state', async () => {
    await _openCase();
    await _askToSuspend();
    replies.case = _ok({ ...CASE, reports: [], restrictions: [
      { id: 'new', kind: 'suspended', nameKey: null, name: null, expiresAt: '2026-12-30T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' },
    ] });
    replies.queue = _ok({ ...QUEUE, players: QUEUE.players.slice(1) });
    const send = _dialog().getByRole('button', { name: 'Suspend' });
    await act(async () => { fireEvent.click(send); fireEvent.click(send); });
    expect(_calls('actions')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved for Aiko: Suspended for 7 days.');
    expect(screen.getByRole('status')).toHaveFocus();
    expect(screen.getByRole('region', { name: 'In force now' })).toHaveTextContent('Suspended until 30 Dec 2026, 14:00 UTC');
    await _press('Suspend');
    expect(_note()).toHaveValue('');
    expect(screen.getByRole('dialog')).toHaveTextContent('There are no open reports to close.');
    await _press('Cancel', _dialog());
    await _press('Back to the list');
    expect(screen.getByText('1 person waiting')).toBeInTheDocument();
  });

  it('cannot be cancelled while it is on its way, and is back when it failed', async () => {
    await _openCase();
    await _askToSuspend();
    let answer: (value: Answer) => void = () => {};
    replies.actions = () => new Promise(resolve => { answer = resolve; });
    await _press('Suspend', _dialog());
    await _press('Cancel', _dialog());
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(_dialog().getByRole('button', { name: 'Sending' })).toBeInTheDocument();
    // A browser closes the dialog by itself after a second press of Escape or Back.
    screen.getByRole<HTMLDialogElement>('dialog').close();
    expect(screen.getByRole('status')).toHaveTextContent('Sending');
    // The answer still belongs to this player, so the case stays.
    fireEvent.click(screen.getByText('Back to the list'));
    fireEvent.click(screen.getByText('Voice off'));
    expect(screen.getByRole('heading', { level: 2, name: 'Aiko' })).toBeInTheDocument();
    await act(async () => { answer({ status: 500 }); });
    expect(_dialog().getByRole('heading', { name: 'Suspend: Aiko' })).toBeInTheDocument();
    expect(_dialog().getByRole('alert')).toHaveTextContent('It may have been saved');
    expect(_note()).toHaveValue('Threats in voice');
  });

  it('removes the name and the line it sits next to', async () => {
    await _openCase();
    await _press('Remove name Aiko');
    _type('A slur');
    await _press('Remove name', _dialog());
    await _press('Remove line Fine line');
    expect(screen.getByRole('dialog')).toHaveTextContent("This can't be undone.");
    _type('Another slur');
    fireEvent.click(_dialog().getByRole('checkbox', { name: /Voice/ }));
    await _press('Remove line', _dialog());
    expect(_calls('actions').map(call => call.body)).toEqual([
      { playerId: AIKO, action: 'remove_name', note: 'A slur', name: 'Aiko', reportIds: ['report-voice', 'report-line'] },
      { playerId: AIKO, action: 'remove_line', note: 'Another slur', lineId: OTHER_LINE, reportIds: ['report-line'] },
    ]);
  });

  it.each([
    ['report_closed', 'Someone already closed this report.'],
    ['restriction_inactive', 'This restriction is already over.'],
    ['not_possible', "This can't be done for this player any more."],
  ])('loads the case again after a 409 %s and keeps the note', async (code, text) => {
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 409, body: { error: 'x', code } };
    replies.case = _ok({ ...CASE, reports: [{ ...VOICE_REPORT, status: 'dismissed', closedAt: '2026-12-23T13:59:00Z' }, LINE_REPORT] });
    await _press('Suspend', _dialog());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(`${text} This try saved nothing, and your note is kept.`);
    expect(screen.getByRole('alert')).toHaveFocus();
    expect(_calls('case')).toHaveLength(2);
    await _press('Dismiss');
    expect(_note()).toHaveValue('Threats in voice');
    expect(_dialog().getAllByRole('checkbox')).toHaveLength(1);
  });

  it('keeps the dialog and the note when it failed, and shows the newest log when it may have been saved', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = () => Promise.reject(new TypeError('Failed to fetch'));
    replies.case = _ok({ ...CASE, log: [{ ...CASE.log[0], logId: 'log-9', action: 'suspend', note: 'Newest entry', expiresAt: null }] });
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent('It may have been saved');
    expect(_dialog().getByRole('alert')).toHaveFocus();
    expect(_note()).toHaveValue('Threats in voice');
    expect(_dialog().getByRole('radio', { name: '7 days' })).toBeChecked();
    expect(screen.getByText('Newest entry')).toBeInTheDocument();
    replies.actions = { status: 400, body: { error: 'Validation failed', details: ['note'] } };
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent('The server did not accept this try.');
    _expectMaybeSaved(_dialog().getByRole('alert'));
    expect(_note()).toHaveValue('Threats in voice');
  });

  it('shows a report that came in meanwhile, but does not tick it', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 500 };
    replies.case = _ok({ ...CASE, reports: [_report('report-new', { kind: 'name' }), ...CASE.reports] });
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('checkbox', { name: /Name: Harassment/ })).not.toBeChecked();
    expect(screen.getByRole('dialog')).toHaveTextContent('This closes 2 reports.');
  });

  it('sends only the reports that the dialog still shows', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 500 };
    replies.case = _ok({ ...CASE, reports: [{ ...VOICE_REPORT, status: 'dismissed', closedAt: '2026-12-23T13:59:00Z' }, LINE_REPORT] });
    await _press('Suspend', _dialog());
    expect(screen.getByRole('dialog')).toHaveTextContent('This closes 1 report.');
    await _press('Suspend', _dialog());
    expect(_calls('actions').map(call => call.body!.reportIds)).toEqual([['report-voice', 'report-line'], ['report-line']]);
  });

  it('warns loudly when no answer came but the restriction is there', async () => {
    const old = { id: 'old', kind: 'suspended' as const, nameKey: null, name: null, expiresAt: '2026-12-24T14:00:00Z', createdAt: '2026-12-20T14:00:00Z' };
    replies.case = _ok({ ...CASE, restrictions: [old] });
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 500 };
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent('It may have been saved');
    expect(_dialog().getByRole('alert')).not.toHaveTextContent('Not on this page when you opened this question');
    replies.case = _ok({ ...CASE, restrictions: [old, { ...old, id: 'new', expiresAt: '2026-12-30T14:00:00Z' }] });
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent('It may have been saved');
    const warning = 'Not on this page when you opened this question: Suspended until 30 Dec 2026, 14:00 UTC. Check whether it is yours.';
    expect(_dialog().getByRole('alert')).toHaveTextContent(warning);
    expect(_dialog().getByRole('button', { name: 'Suspend again' })).toBeEnabled();
    expect(_note()).toHaveValue('Threats in voice');
    replies.actions = { status: 400, body: { error: 'Validation failed' } };
    await _press('Suspend again', _dialog());
    _expectMaybeSaved(_dialog().getByRole('alert'));
    expect(_dialog().getByRole('alert')).toHaveTextContent(warning);
    expect(_dialog().getByRole('button', { name: 'Suspend again' })).toBeEnabled();
  });

  it('names each restriction that was not there, because the older one can be the newer action', async () => {
    await _openCase();
    await _press('Voice off');
    fireEvent.click(_dialog().getByRole('radio', { name: '1 day' }));
    _type('First');
    replies.case = { status: 500 };
    await _press('Voice off', _dialog());
    expect(screen.getByRole('status')).toHaveTextContent('Saved for Aiko');
    await _press('Voice off');
    fireEvent.click(_dialog().getByRole('radio', { name: '30 days' }));
    _type('Second');
    const day = { id: 'day', kind: 'voice' as const, nameKey: null, name: null, expiresAt: '2026-12-24T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' };
    replies.case = _ok({ ...CASE, restrictions: [day] });
    await _press('Load the case again', _dialog());
    replies.actions = { status: 500 };
    replies.case = _ok({ ...CASE, restrictions: [day, { ...day, id: 'month', expiresAt: '2027-01-22T14:00:00Z' }] });
    await _press('Voice off again', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent(
      'Not on this page when you opened this question: Voice off until 24 Dec 2026, 14:00 UTC, Voice off until 22 Jan 2027, 14:00 UTC. Check whether it is yours.',
    );
    expect(_dialog().getByRole('alert')).not.toHaveTextContent('probably');
  });

  it('keeps saying it after a 429', async () => {
    await _openCase();
    await _press('Remove line Fine line');
    _type('A slur');
    replies.actions = { status: 500 };
    await _press('Remove line', _dialog());
    replies.actions = { status: 429, body: { error: 'x' } };
    await _press('Remove line', _dialog());
    _expectMaybeSaved(_dialog().getByRole('alert'));
    await _press('Remove line', _dialog());
    _expectMaybeSaved(_dialog().getByRole('alert'));
  });

  it.each([
    ['report_closed', 'Suspend', 'Someone already closed this report.'],
    ['restriction_inactive', /^Lift/, 'This restriction is already over.'],
  ])('carries it into the 409 %s', async (code, action, text) => {
    replies.case = _ok({ ...CASE, restrictions: [
      { id: 'voice', kind: 'voice', nameKey: null, name: null, expiresAt: null, createdAt: '2026-12-20T14:00:00Z' },
    ] });
    await _openCase();
    await _press(action);
    if (action === 'Suspend') fireEvent.click(_dialog().getByRole('radio', { name: '7 days' }));
    _type('A note');
    replies.actions = { status: 500 };
    await _press(action, _dialog());
    replies.actions = { status: 409, body: { error: 'x', code } };
    await _press(action, _dialog());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    _expectMaybeSaved(screen.getByRole('alert'));
    expect(screen.getByRole('alert')).toHaveTextContent('Your note is kept.');
  });

  it('asks for the case first when a question opens on one that could not be loaded again', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = replies.case = () => Promise.reject(new TypeError('Failed to fetch'));
    await _press('Suspend', _dialog());
    await _press('Cancel', _dialog());
    await _askToSuspend();
    expect(_dialog().getByRole('alert')).toHaveTextContent('What you see may be out of date.');
    expect(_dialog().getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(_dialog().queryByRole('button', { name: /Suspend/ })).not.toBeInTheDocument();
    replies.case = _ok({ ...CASE, reports: [{ ...VOICE_REPORT, status: 'actioned', closedAt: '2026-12-23T14:00:00Z' }, LINE_REPORT], restrictions: [
      { id: 'new', kind: 'suspended', nameKey: null, name: null, expiresAt: '2026-12-30T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' },
    ] });
    await _press('Load the case again', _dialog());
    expect(_dialog().getByRole('alert')).toHaveFocus();
    expect(_dialog().getByRole('alert')).toHaveTextContent('Not on this page when you opened this question: Suspended until 30 Dec 2026, 14:00 UTC.');
    expect(_dialog().getByRole('button', { name: 'Suspend again' })).toBeEnabled();
    expect(screen.getByRole('dialog')).toHaveTextContent('This closes 1 report.');
    expect(_calls('actions')).toHaveLength(1);
  });

  it('loads the case before the next try when no answer came and the reload failed', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = replies.case = () => Promise.reject(new TypeError('Failed to fetch'));
    await _press('Suspend', _dialog());
    _expectMaybeSaved(_dialog().getByRole('alert'));
    expect(_dialog().getByRole('alert')).toHaveTextContent('What you see may be out of date.');
    expect(_dialog().queryByRole('button', { name: /Suspend/ })).not.toBeInTheDocument();
    await _press('Load the case again', _dialog());
    expect(_dialog().getByRole('alert')).toHaveFocus();
    const { reply, answer } = _later();
    replies.case = reply;
    await _press('Load the case again', _dialog());
    await _press('Loading', _dialog());
    await _press('Cancel', _dialog());
    expect(_calls('case')).toHaveLength(4);
    await answer(_ok({ ...CASE, reports: [{ ...VOICE_REPORT, status: 'actioned', closedAt: '2026-12-23T14:00:00Z' }, LINE_REPORT], restrictions: [
      { id: 'new', kind: 'suspended', nameKey: null, name: null, expiresAt: '2026-12-30T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' },
    ] }));
    expect(_calls('actions')).toHaveLength(1);
    expect(_dialog().getByRole('alert')).toHaveFocus();
    expect(_dialog().getByRole('alert')).toHaveTextContent('Not on this page when you opened this question: Suspended until 30 Dec 2026, 14:00 UTC.');
    expect(_dialog().getByRole('alert')).not.toHaveTextContent('out of date');
    expect(_note()).toHaveValue('Threats in voice');
    replies.actions = _ok({ logId: 'log-3', pending: [] });
    await _press('Suspend again', _dialog());
    expect(_calls('actions')[1].body).toMatchObject({ days: 7, reportIds: ['report-line'] });
  });

  it.each([200, 404, 409, 500])('keeps a late %i away from the player opened after leaving and coming back', async status => {
    const { unmount } = await _openCase();
    const _answerAiko = await _suspendLater();
    _leave(unmount);
    replies.case = _ok(SAM_CASE);
    await _openCase('Sam');
    const asked = calls.length;
    await _answerAiko({ status, body: { logId: 'log-2', pending: ['seat'] } });
    expect(calls).toHaveLength(asked);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Not confirmed yet' })).not.toBeInTheDocument();
  });

  it('does not let a late answer end the action that is on its way now', async () => {
    const { unmount } = await _openCase();
    const _answerAiko = await _suspendLater();
    _leave(unmount);
    replies.case = _ok(SAM_CASE);
    await _openCase('Sam');
    const _answerSam = await _suspendLater();
    await _answerAiko(_ok({ logId: 'log-2', pending: [] }));
    expect(_dialog().getByRole('heading', { name: 'Suspend: Sam' })).toBeInTheDocument();
    expect(_dialog().getByRole('button', { name: 'Sending' })).toBeInTheDocument();
    await _answerSam(_ok({ logId: 'log-3', pending: [] }));
    expect(screen.getByRole('status')).toHaveTextContent('Saved for Sam: Suspended for 7 days.');
  });

  it('says that it is saved when only the reload fails', async () => {
    await _openCase();
    await _askToSuspend();
    replies.case = { status: 500 };
    await _press('Suspend', _dialog());
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
    expect(screen.getByRole('alert')).toHaveTextContent('This case could not be loaded again.');
    replies.case = _ok(CASE);
    await _press('Try again');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps what did not confirm on the page, with Retry, until it is done', async () => {
    await _openCase();
    await _press('Remove line Fine line');
    _type('A slur');
    replies.actions = _ok({ logId: 'log-2', pending: ['clip', 'players'] });
    await _press('Remove line', _dialog());
    const _box = () => within(screen.getByRole('region', { name: 'Not confirmed yet' }));
    expect(_box().getByText(/already in force/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved for Aiko: Line removed. Some parts did not confirm. They are at the top of this page.');
    expect(_box().getByRole('listitem')).toHaveTextContent('Remove line, Aiko: the recording in storage, the screens of people at the table');
    await _press('Back to the list');
    replies.retry = { status: 500 };
    await _press(/^Retry/);
    expect(_box().getByRole('alert')).toHaveTextContent('That did not work. Try again.');
    replies.retry = _ok({ logId: 'log-2', pending: ['clip'] });
    await act(async () => { const retry = _box().getByRole('button', { name: /^Retry/ }); fireEvent.click(retry); fireEvent.click(retry); });
    expect(_calls('retry').map(call => call.body)).toEqual([{ logId: 'log-2' }, { logId: 'log-2' }]);
    expect(_box().getByRole('listitem')).not.toHaveTextContent('screens');
    expect(_box().getByRole('alert')).toHaveTextContent('Still not confirmed.');
    replies.retry = _ok({ logId: 'log-2', pending: [] });
    await _press(/^Retry/);
    expect(screen.queryByRole('region', { name: 'Not confirmed yet' })).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });

  it('no longer points to unconfirmed parts once Retry confirmed them all', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = _ok({ logId: 'log-2', pending: ['seat'] });
    await _press('Suspend', _dialog());
    expect(screen.getByRole('status')).toHaveTextContent('Some parts did not confirm.');
    replies.retry = _ok({ logId: 'log-2', pending: [] });
    screen.getByRole('button', { name: /^Retry/ }).focus();
    await _press(/^Retry/);
    expect(screen.getByRole('status')).toHaveTextContent('Saved for Aiko: Suspended for 7 days.');
    expect(screen.getByRole('status')).not.toHaveTextContent('Some parts');
    expect(screen.getByRole('heading', { name: 'Player reports' })).toHaveFocus();
  });

  it('sends nothing to the analytics and leaves the address alone', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 500 };
    await _press('Suspend', _dialog());
    expect(trackEvent).not.toHaveBeenCalled();
    expect(trackException).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/moderation');
  });
});

describe('when the session runs out', () => {
  it('keeps the case and the note, and goes on after a new sign-in', async () => {
    await _openCase();
    await _askToSuspend();
    await _emit(null);
    expect(_dialog().getByText(ENDED, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Aiko' })).toBeInTheDocument();
    expect(_note()).toHaveValue('Threats in voice');
    await _emit(_account('vivek', 'new-token'));
    expect(screen.queryByText(ENDED, { exact: false })).not.toBeInTheDocument();
    await _press('Suspend', _dialog());
    expect(_calls('actions').map(({ token, body }) => [token, body!.note, body!.days])).toEqual([['new-token', 'Threats in voice', 7]]);
  });

  it('says so when the server no longer takes the token', async () => {
    await _openCase();
    await _askToSuspend();
    const before = { ...replies };
    replies.actions = replies.case = replies.queue = { status: 404, body: { error: 'Not found' } };
    await _press('Suspend', _dialog());
    expect(_dialog().getByText(ENDED, { exact: false })).toBeInTheDocument();
    expect(_note()).toHaveValue('Threats in voice');
    Object.assign(replies, before, { actions: _ok({ logId: 'log-2', pending: [] }) });
    await _emit(_account('vivek', 'new-token'));
    expect(screen.queryByText(ENDED, { exact: false })).not.toBeInTheDocument();
    await _press('Suspend', _dialog());
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('still knows after a new sign-in that a try got no answer, and loads the case first', async () => {
    await _openCase();
    await _askToSuspend();
    _dialog().getAllByRole('checkbox').forEach(box => fireEvent.click(box));
    replies.actions = () => Promise.reject(new TypeError('Failed to fetch'));
    await _press('Suspend', _dialog());
    const before = { ...replies };
    replies.actions = replies.case = replies.queue = { status: 404 };
    await _press('Suspend', _dialog());
    expect(_dialog().getByText(ENDED, { exact: false })).toBeInTheDocument();
    Object.assign(replies, before, { case: _ok({ ...CASE, restrictions: [
      { id: 'new', kind: 'suspended', nameKey: null, name: null, expiresAt: '2026-12-30T14:00:00Z', createdAt: '2026-12-23T14:00:00Z' },
    ] }) });
    await _emit(_account('vivek', 'new-token'));
    _expectMaybeSaved(_dialog().getByRole('alert'));
    await _press('Load the case again', _dialog());
    expect(_calls('actions')).toHaveLength(2);
    expect(_calls('case').at(-1)!.token).toBe('new-token');
    expect(_dialog().getByRole('alert')).toHaveTextContent('Not on this page when you opened this question: Suspended until 30 Dec 2026, 14:00 UTC.');
    expect(_dialog().getByRole('button', { name: 'Suspend again' })).toBeEnabled();
  });

  it('does not take one refused action for a lost sign-in', async () => {
    await _openCase();
    await _askToSuspend();
    replies.actions = { status: 404, body: { error: 'Not found' } };
    await _press('Suspend', _dialog());
    expect(_dialog().getByRole('alert')).toHaveTextContent('This try saved nothing.');
    expect(screen.queryByText(ENDED, { exact: false })).not.toBeInTheDocument();
    expect(_note()).toHaveValue('Threats in voice');
  });

  it('takes the message back when the same token works again', async () => {
    await _open();
    const { queue } = replies;
    replies.queue = { status: 404 };
    await _press('Refresh');
    expect(screen.getByText(ENDED, { exact: false })).toBeInTheDocument();
    replies.queue = queue;
    await _press('Refresh');
    expect(screen.queryByText(ENDED, { exact: false })).not.toBeInTheDocument();
  });

  it('does not ask again when only the token is new', async () => {
    await _openCase();
    await _emit(_account('vivek', 'new-token'));
    expect(_calls('queue')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'Aiko' })).toBeInTheDocument();
  });

  it.each([false, true])('starts over for another account (an action is on its way: %s)', async isSending => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = await _openCase();
    const _answer = isSending ? await _suspendLater() : null;
    replies.queue = { status: 404 };
    await _emit(_account('someone'));
    expect(_calls('queue').at(-1)!.token).toBe('someone-token');
    const asked = calls.length;
    await _answer?.({ status: 500 });
    expect(calls).toHaveLength(asked);
    expect(container).not.toHaveTextContent('Aiko');
    expect(screen.getByRole('heading', { name: 'This page could not be found' })).toBeInTheDocument();
  });

  it.each([false, true])('forgets everything once the page is left (an action is on its way: %s)', async isSending => {
    const { unmount } = await _openCase();
    const _answer = isSending ? await _suspendLater() : null;
    _leave(unmount);
    replies.queue = () => new Promise(() => {});
    const { container } = await _open();
    const asked = calls.length;
    await _answer?.({ status: 500 });
    expect(calls).toHaveLength(asked);
    expect(container.textContent).toBe('');
  });

  it.each(['case', 'search', 'retry'])('asks nothing more with the old token after a late refusal of /%s', async path => {
    await _open();
    const { reply, answer } = _later();
    if (path === 'search') fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Ken' } });
    if (path === 'retry') {
      await _press('Aiko');
      replies.actions = _ok({ logId: 'log-2', pending: ['seat'] });
      await _askToSuspend();
      await _press('Suspend', _dialog());
    }
    replies[path] = reply;
    await _press({ case: 'Aiko', search: 'Search', retry: /^Retry/ }[path]!);
    await _emit(_account('someone'));
    const asked = calls.length;
    await answer({ status: 404 });
    expect(calls).toHaveLength(asked);
    expect(screen.queryByText(ENDED, { exact: false })).not.toBeInTheDocument();
  });
});

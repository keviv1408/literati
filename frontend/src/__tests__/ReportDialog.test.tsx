import type { Session } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider, useSafety } from '@/contexts/SafetyContext';
import { trackEvent } from '@/lib/analytics';
import { saveGuestSession } from '@/lib/guestSession';
import { saveSafetyAnswer } from '@/lib/safetyAnswer';
import type { SafetyTarget } from '@/lib/safetyApi';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));

let mockSession: Session | null = null;
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: mockSession, loading: false, displayName: null }),
}));

type Reply = { status?: number; body?: unknown };
type Answer = () => Reply | Promise<Reply>;
const calls: { path: string; body: Record<string, unknown>; token?: string }[] = [];
let replies: Record<string, Answer>;
const _sent = (path = '/api/safety/reports') => calls.filter(call => call.path === path);
const _later = () => {
  let finish!: (reply: Reply) => void;
  const reply = new Promise<Reply>(resolve => { finish = resolve; });
  return { reply, finish };
};

const KIM: SafetyTarget = { playerId: 'kim', name: 'Kim', roomCode: 'ABC123' };
const FIRST = { lineId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', text: 'Not a chance' };
const SECOND = { lineId: '16fd2706-8baf-433b-82eb-8c7fada847da', text: 'Take it!' };

let safety!: ReturnType<typeof useSafety>;
function Probe({ target }: { target: SafetyTarget }) {
  const current = useSafety();
  useLayoutEffect(() => { safety = current; });
  return <button type="button" onClick={() => current.openReport(target)}>Open</button>;
}
const _view = (target: SafetyTarget) => <GuestProvider><SafetyProvider><Probe target={target} /></SafetyProvider></GuestProvider>;
const _show = (target: SafetyTarget) => render(_view(target));
async function _press(name: string | RegExp) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}
async function _open(target = KIM) {
  _show(target);
  await _openNow();
}
async function _openNow() {
  screen.getByRole('button', { name: 'Open' }).focus();
  await _press('Open');
}
const _pick = (group: string, name: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('radio', { name }));
const _options = (group: string) =>
  within(screen.getByRole('group', { name: group })).getAllByRole('radio').map(radio => radio.closest('label')!.textContent);
const _send = () => screen.getByRole('button', { name: 'Send report' });
const WHAT = 'What is it about?';
const WHY = 'Why?';

const originalFetch = global.fetch;
beforeEach(() => {
  localStorage.clear();
  saveGuestSession('Ada');
  saveSafetyAnswer('adult');
  mockSession = null;
  calls.length = 0;
  jest.mocked(trackEvent).mockClear();
  replies = {
    '/api/auth/guest': () => ({ body: { token: 'guest-token', session: { sessionId: 's', displayName: 'Ada', expiresAt: Date.now() + 86_400_000 } } }),
    '/api/safety/reports': () => ({ status: 201, body: { received: true } }),
    '/api/safety/lines': () => ({ body: { lines: [FIRST, SECOND] } }),
    '/api/safety/block': () => ({ body: { blocked: true } }),
  };
  // Like a browser, the first control in the dialog gets the focus.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector<HTMLElement>('button, input')?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  AbortSignal.timeout ??= () => new AbortController().signal;
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url, 'http://localhost').pathname;
    // Like a browser, a stopped request is not sent, or fails at once.
    init.signal?.throwIfAborted();
    const stopped = new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')));
    });
    stopped.catch(() => {});
    calls.push({ path, body: init.body && JSON.parse(init.body as string), token: (init.headers as Record<string, string>).Authorization });
    const { status = 200, body } = await Promise.race([replies[path](), stopped]);
    return { ok: status < 400, status, json: async () => body };
  }) as unknown as typeof fetch;
});
afterEach(() => { global.fetch = originalFetch; });

it.each([
  ['Their name', { kind: 'name' }],
  ['Voice', { kind: 'voice' }],
  ['Something else', { kind: 'other' }],
])('sends %s with who, where and why', async (kind, body) => {
  await _open();
  _pick(WHAT, kind);
  _pick(WHY, 'Threats');
  await _press('Send report');
  expect(_sent()).toEqual([{ path: '/api/safety/reports', token: 'Bearer guest-token', body: { playerId: 'kim', roomCode: 'ABC123', reason: 'threats', ...body } }]);
  expect(trackEvent).not.toHaveBeenCalled();
});

it.each([
  ['Harassment', 'harassment'], ['Hate', 'hate'], ['Threats', 'threats'],
  ['Sexual content', 'sexual'], ['Personal information', 'personal_info'], ['Other', 'other'],
])('sends the reason %s and the note', async (name, reason) => {
  await _open();
  _pick(WHAT, 'Something else');
  _pick(WHY, name);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  In the lobby. ' } });
  await _press('Send report');
  expect(_sent()[0].body).toEqual({ playerId: 'kim', roomCode: 'ABC123', kind: 'other', reason, note: 'In the lobby.' });
});

it('sends nothing before both questions have an answer', async () => {
  await _open();
  expect(_send()).toBeDisabled();
  _pick(WHAT, 'Voice');
  expect(_send()).toBeDisabled();
  _pick(WHY, 'Hate');
  expect(_send()).toBeEnabled();
});

it('sends an account’s own token', async () => {
  mockSession = { user: { id: 'me' }, access_token: 'account-token' } as Session;
  replies['/api/safety/me'] = () => ({ body: { ageGroup: 'adult', rulesVersion: 1, needs: null, restrictions: [] } });
  localStorage.clear();
  await _open();
  _pick(WHAT, 'Voice');
  _pick(WHY, 'Hate');
  await _press('Send report');
  expect(_sent()[0].token).toBe('Bearer account-token');
});

it('sends one request when Send is pressed twice, and keeps the focus on it', async () => {
  const answer = _later();
  replies['/api/safety/reports'] = () => answer.reply;
  await _open();
  _pick(WHAT, 'Their name');
  _pick(WHY, 'Hate');
  const send = _send();
  send.focus();
  await act(async () => { send.click(); send.click(); });
  expect(send).toHaveTextContent('Sending');
  expect(send).toHaveFocus();
  await act(async () => { send.click(); });
  await act(async () => answer.finish({ status: 201, body: { received: true } }));
  expect(_sent()).toHaveLength(1);
  expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeVisible();
});

describe('while a report is on its way', () => {
  let answer: ReturnType<typeof _later>;
  beforeEach(async () => {
    answer = _later();
    replies['/api/safety/reports'] = () => answer.reply;
  });
  async function _sendOne() {
    _pick(WHAT, 'Their name');
    _pick(WHY, 'Hate');
    await _press('Send report');
  }

  it.each([
    ['Cancel', () => _press('Cancel')],
    ['Escape', async () => { fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true })); }],
  ])('%s stops it and closes the form at once', async (_name, leave) => {
    await _open();
    await _sendOne();
    const { signal } = jest.mocked(global.fetch).mock.lastCall![1]!;
    expect(signal!.aborted).toBe(false);
    await act(leave);
    expect(signal!.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
    expect(trackEvent).not.toHaveBeenCalled();
    await _openNow();
    expect(screen.queryByRole('alert')).toBeNull();
    replies['/api/safety/reports'] = () => ({ status: 201, body: { received: true } });
    await _sendOne();
    expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeVisible();
  });

  it('is not sent later when the player left while the guest token was on its way', async () => {
    const token = _later();
    const register = replies['/api/auth/guest'];
    replies['/api/auth/guest'] = () => token.reply;
    replies['/api/safety/lines'] = () => ({ body: { lines: [] } });
    await _open();
    await _sendOne();
    await _press('Cancel');
    await act(async () => token.finish(await register()));
    expect(_sent()).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('gives up after 15 seconds and says so', async () => {
    jest.useFakeTimers();
    try {
      await _open();
      await _sendOne();
      await act(async () => { await jest.advanceTimersByTimeAsync(15_000); });
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send your report. Try again.");
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not count for the next player', async () => {
    await _open();
    await _sendOne();
    act(() => safety.openReport({ playerId: 'lee', name: 'Lee', roomCode: 'ABC123' }));
    for (const option of screen.getAllByRole('radio')) expect(option).not.toBeChecked();
    await act(async () => answer.finish({ status: 201, body: { received: true } }));
    expect(screen.getByRole('dialog', { name: 'Report Lee' })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Report sent' })).toBeNull();
  });
});

it('closes when someone else signs in', async () => {
  replies['/api/safety/merge-guest'] = () => ({ body: {} });
  replies['/api/safety/me'] = () => ({ body: { ageGroup: 'adult', rulesVersion: 1, needs: null, restrictions: [] } });
  const app = _show(KIM);
  await _openNow();
  expect(screen.getByRole('dialog', { name: 'Report Kim' })).toBeVisible();
  mockSession = { user: { id: 'me' }, access_token: 'account-token' } as Session;
  await act(async () => app.rerender(_view(KIM)));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each<[string, Answer, string]>([
  ['the network fails', () => { throw new TypeError('Failed to fetch'); }, "Couldn't send your report. Try again."],
  ['the server fails', () => ({ status: 500, body: { error: 'Broken' } }), "Couldn't send your report. Try again."],
  ['there were too many', () => ({ status: 429, body: { error: 'Server text' } }), "You've sent too many reports for now. Try again later."],
  ['the two never shared the room', () => ({ status: 404, body: { error: 'Server text' } }), 'You can only report people you shared a room with in the last 30 days.'],
  ['the line is not known', () => ({ status: 400, body: { error: 'Server text', code: 'line_unknown' } }), "We couldn't find that line. Pick another one or something else."],
])('keeps everything and can send again when %s', async (_name, reply, text) => {
  replies['/api/safety/reports'] = reply;
  await _open();
  _pick(WHAT, 'A custom line');
  _pick('Which line?', 'Take it!');
  _pick(WHY, 'Hate');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Twice in a row' } });
  await _press('Send report');
  expect(screen.getByRole('alert')).toHaveTextContent(text);
  expect(screen.queryByText('Server text')).toBeNull();
  expect(screen.getByRole('textbox')).toHaveValue('Twice in a row');
  for (const name of ['A custom line', 'Take it!', 'Hate']) expect(screen.getByRole('radio', { name })).toBeChecked();
  replies['/api/safety/reports'] = () => ({ status: 201, body: { received: true } });
  await _press('Send report');
  expect(_sent()).toHaveLength(2);
  expect(_sent()[1].body).toEqual(_sent()[0].body);
  expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeVisible();
});

describe('custom lines', () => {
  it('lists that player’s lines from the room and sends the picked one', async () => {
    await _open();
    expect(_sent('/api/safety/lines')).toEqual([{ path: '/api/safety/lines', token: 'Bearer guest-token', body: { playerId: 'kim', roomCode: 'ABC123' } }]);
    expect(_options(WHAT)).toEqual(['Their name', 'A custom line', 'Voice', 'Something else']);
    expect(screen.queryByRole('group', { name: 'Which line?' })).toBeNull();
    _pick(WHAT, 'A custom line');
    _pick(WHY, 'Sexual content');
    expect(_options('Which line?')).toEqual(['Not a chance', 'Take it!']);
    expect(_send()).toBeDisabled();
    _pick('Which line?', 'Not a chance');
    await _press('Send report');
    expect(_sent()[0].body).toEqual({ playerId: 'kim', roomCode: 'ABC123', kind: 'line', reason: 'sexual', lineId: FIRST.lineId });
  });

  it('has the last line heard in this room already picked', async () => {
    _show(KIM);
    act(() => safety.heardLine('kim', { ...SECOND, roomCode: 'ABC123' }));
    await _openNow();
    _pick(WHAT, 'A custom line');
    expect(screen.getByRole('radio', { name: 'Take it!' })).toBeChecked();
  });

  it('does not offer a line that was heard in another room', async () => {
    replies['/api/safety/lines'] = () => ({ status: 500, body: {} });
    _show(KIM);
    act(() => safety.heardLine('kim', { ...SECOND, roomCode: 'OTHER1' }));
    await _openNow();
    expect(_options(WHAT)).toEqual(['Their name', 'Voice', 'Something else']);
  });

  it('opens on the pressed line, also while the list is loading and when it fails', async () => {
    const answer = _later();
    replies['/api/safety/lines'] = () => answer.reply;
    _show({ ...KIM, lineId: SECOND.lineId });
    act(() => safety.heardLine('kim', { ...SECOND, roomCode: 'ABC123' }));
    await _openNow();
    for (const name of ['A custom line', 'Take it!']) expect(screen.getByRole('radio', { name })).toBeChecked();
    await act(async () => answer.finish({ status: 500, body: {} }));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load their custom lines.");
    expect(screen.getByRole('radio', { name: 'Take it!' })).toBeChecked();
    _pick(WHY, 'Hate');
    await _press('Send report');
    expect(_sent()[0].body).toMatchObject({ kind: 'line', lineId: SECOND.lineId });
  });

  it('can load the list again and keeps what was chosen meanwhile', async () => {
    replies['/api/safety/lines'] = () => ({ status: 500, body: {} });
    await _open();
    _pick(WHAT, 'Something else');
    replies['/api/safety/lines'] = () => ({ body: { lines: [FIRST] } });
    screen.getByRole('button', { name: 'Try again' }).focus();
    await _press('Try again');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('group', { name: WHAT })).toHaveFocus();
    expect(_options(WHAT)).toContain('A custom line');
    expect(screen.getByRole('radio', { name: 'Something else' })).toBeChecked();
  });

  it('is not offered for a player without any', async () => {
    replies['/api/safety/lines'] = () => ({ body: { lines: [] } });
    await _open();
    expect(_options(WHAT)).toEqual(['Their name', 'Voice', 'Something else']);
  });
});

it.each(['13_to_17', null] as const)('offers no line and no voice when the age group is %s', async group => {
  localStorage.clear();
  saveGuestSession('Ada');
  if (group) saveSafetyAnswer(group);
  _show({ ...KIM, lineId: SECOND.lineId });
  act(() => safety.heardLine('kim', { ...SECOND, roomCode: 'ABC123' }));
  await _openNow();
  expect(_options(WHAT)).toEqual(['Their name', 'Something else']);
  expect(screen.queryByText('Take it!')).toBeNull();
  expect(_sent('/api/safety/lines')).toEqual([]);
});

it('offers only the name from a public profile', async () => {
  await _open({ username: 'kim_01', name: 'Kim' });
  expect(screen.getByRole('dialog', { name: 'Report this name' })).toHaveTextContent('Kim');
  expect(screen.queryByRole('group', { name: WHAT })).toBeNull();
  _pick(WHY, 'Personal information');
  await _press('Send report');
  expect(_sent()[0].body).toEqual({ username: 'kim_01', kind: 'name', reason: 'personal_info' });
  expect(_sent('/api/safety/lines')).toEqual([]);
  // The block that follows shows on the profile, which knows only this name.
  await _press('Block Kim');
  await _press('Block');
  expect(_sent('/api/safety/block')[0].body).toEqual({ username: 'kim_01' });
  expect(safety.blocked.has('kim_01')).toBe(true);
});

it('says so when the name on a public profile is gone', async () => {
  replies['/api/safety/reports'] = () => ({ status: 404, body: { error: 'Not found' } });
  await _open({ username: 'kim_01', name: 'Kim' });
  _pick(WHY, 'Hate');
  await _press('Send report');
  expect(screen.getByRole('alert')).toHaveTextContent("We couldn't find this player.");
});

it('takes 500 characters and no more', async () => {
  const user = userEvent.setup();
  await _open();
  const note = screen.getByRole('textbox', { name: 'Note (optional, up to 500 characters)' });
  fireEvent.change(note, { target: { value: 'a'.repeat(499) } });
  await user.type(note, 'bc');
  expect(note).toHaveValue(`${'a'.repeat(499)}b`);
});

describe('focus', () => {
  it('starts on Cancel and goes back to the pressed button', async () => {
    await _open();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await _press('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
    expect(_sent()).toEqual([]);
  });

  it('goes back there from the result too', async () => {
    await _open();
    _pick(WHAT, 'Their name');
    _pick(WHY, 'Hate');
    await _press('Send report');
    expect(screen.getByRole('dialog', { name: 'Report sent' }))
      .toHaveTextContent("Thanks. We look at reports within 72 hours. We won't tell Kim.");
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus();
    await _press('Done');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  });
});

describe('the result', () => {
  async function _sendOne() {
    _pick(WHAT, 'Their name');
    _pick(WHY, 'Hate');
    await _press('Send report');
  }

  it('leads to the block question, and from there back to the pressed button', async () => {
    await _open();
    await _sendOne();
    await _press('Block Kim');
    expect(screen.queryByRole('dialog', { name: 'Report sent' })).toBeNull();
    expect(screen.getByRole('alertdialog', { name: 'Block Kim?' })).toBeVisible();
    await _press('Block');
    await waitFor(() => expect(safety.blocked.has('kim')).toBe(true));
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  });

  it('does not offer to block someone who is blocked', async () => {
    _show(KIM);
    act(() => safety.syncBlocked(['kim']));
    await _openNow();
    await _sendOne();
    expect(screen.queryByRole('button', { name: 'Block Kim' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Done' })).toBeVisible();
  });
});

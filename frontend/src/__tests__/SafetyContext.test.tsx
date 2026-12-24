import type { Session } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import GuestNameModal from '@/components/GuestNameModal';
import { GuestProvider, useGuest } from '@/contexts/GuestContext';
import { SafetyProvider, useSafety } from '@/contexts/SafetyContext';
import { trackEvent } from '@/lib/analytics';
import { createRoom, getGuestBearerToken } from '@/lib/api';
import { saveToken } from '@/lib/backendSession';
import { loadGuestSession, saveGuestSession } from '@/lib/guestSession';
import { isRefusedOnDevice, loadSafetyAnswer, saveSafetyAnswer } from '@/lib/safetyAnswer';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));

let mockSession: Session | null = null;
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: mockSession, loading: false, displayName: null }),
  useAccountProfile: () => null,
}));

type Reply = { status?: number; body: unknown };
const calls: { path: string; body: Record<string, unknown> | null; token: string | null }[] = [];
let replies: Record<string, (body: Record<string, unknown> | null) => Reply | Promise<Reply>>;
const ADULT = { ageGroup: 'adult', rulesVersion: 1, needs: null, restrictions: [] };
const UNANSWERED = { ageGroup: null, rulesVersion: null, needs: 'rules', restrictions: [] };
const BUSY = { status: 503, body: { error: 'Unavailable', code: 'safety_unavailable' } };
const _paths = () => calls.map(call => call.path);
const _sent = (path: string) => calls.filter(call => call.path === path);

const originalFetch = global.fetch;
let safety!: ReturnType<typeof useSafety>;
let guest!: ReturnType<typeof useGuest>;
function Probe() {
  const current = useSafety();
  const currentGuest = useGuest();
  useLayoutEffect(() => { safety = current; guest = currentGuest; });
  return <p data-testid="needs">{String(current.needs)}</p>;
}
const view = <GuestProvider><SafetyProvider><Probe /><GuestNameModal /></SafetyProvider></GuestProvider>;
const _signIn = (id = 'member') => { mockSession = { user: { id }, access_token: `${id}-token` } as Session; };

function _answer(age: string) {
  fireEvent.change(screen.getByLabelText('How old are you?'), { target: { value: age } });
  fireEvent.click(screen.getByRole('button', { name: 'I agree' }));
}
async function _ask(): Promise<{ result: Promise<boolean> }> {
  let result!: Promise<boolean>;
  await act(async () => { result = safety.requireReady(); });
  return { result };
}

beforeEach(() => {
  localStorage.clear();
  mockSession = null;
  calls.length = 0;
  jest.mocked(trackEvent).mockClear();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  AbortSignal.timeout ??= () => new AbortController().signal;
  replies = {
    '/api/safety/names': () => ({ body: { names: ['Quiet Otter 41', 'Brave Fox 12'] } }),
    '/api/safety/me': () => ({ body: ADULT }),
    '/api/safety/agree': body => ({ body: { ...ADULT, ageGroup: body!.ageGroup, needs: body!.ageGroup === 'under_13' ? 'refused' : null } }),
    '/api/safety/merge-guest': () => ({ body: {} }),
    '/api/auth/guest': body => ({ body: { token: 'fresh', session: { sessionId: 's', displayName: body!.displayName, expiresAt: Date.now() + 86_400_000 } } }),
  };
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const body = init.body ? JSON.parse(init.body as string) : null;
    calls.push({ path, body, token: (init.headers as Record<string, string>).Authorization ?? null });
    const reply = await replies[path](body);
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body };
  }) as unknown as typeof fetch;
});
afterEach(() => { global.fetch = originalFetch; jest.useRealTimers(); });

describe('without a provider', () => {
  it('counts everyone as an adult with nothing left to do', async () => {
    render(<GuestProvider><Probe /></GuestProvider>);
    expect(safety).toMatchObject({ needs: null, ageGroup: 'adult' });
    await expect(safety.requireReady()).resolves.toBe(true);
  });
});

describe('a guest', () => {
  it('is asked once, and neither the device nor a request holds the number', async () => {
    render(view);
    expect(screen.getByTestId('needs')).toHaveTextContent('rules');
    const { result } = await _ask();
    expect(screen.getByRole('dialog', { name: 'Before you play' })).toBeVisible();
    await act(async () => _answer('47'));
    await expect(result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { await getGuestBearerToken('Ada', 'key'); });

    expect(_sent('/api/auth/guest')[0].body).toEqual({ displayName: 'Ada', recoveryKey: 'key', ageGroup: 'adult', rulesVersion: 1 });
    expect(Object.keys(JSON.parse(localStorage.getItem('literati_safety')!)).sort()).toEqual(['ageGroup', 'answeredAt', 'rulesVersion']);
    expect(JSON.stringify([calls.map(call => call.body), jest.mocked(trackEvent).mock.calls])).not.toContain('47');
    await expect((await _ask()).result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('starts nothing when they close the form', async () => {
    render(view);
    const { result } = await _ask();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await expect(result).resolves.toBe(false);
    expect(loadSafetyAnswer()).toBeNull();
  });

  it('under 13 sees one line without a reason, also after a reload, until 24 hours pass', async () => {
    jest.useFakeTimers();
    const { unmount } = render(view);
    const { result } = await _ask();
    await act(async () => _answer('12'));
    await expect(result).resolves.toBe(false);
    expect(screen.getByRole('dialog')).toHaveTextContent(/^You can't play Literati\.Close$/);
    unmount();

    render(view);
    expect(screen.getByTestId('needs')).toHaveTextContent('refused');
    await expect((await _ask()).result).resolves.toBe(false);
    expect(screen.getByRole('dialog')).toHaveTextContent("You can't play Literati.");
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    act(() => { jest.advanceTimersByTime(24 * 60 * 60 * 1000); });
    await _ask();
    expect(screen.getByLabelText('How old are you?')).toHaveValue('');
    expect(_paths()).toEqual([]);
  });

  it('under 18 picks an app-made name, with no text field, and keeps their key on a rename', async () => {
    const first = saveGuestSession('Ada');
    saveSafetyAnswer('13_to_17');
    render(view);
    expect(screen.getByTestId('needs')).toHaveTextContent('name');
    let named!: ReturnType<typeof guest.requireGuestName>;
    await act(async () => { named = guest.requireGuestName(); });
    expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Another one' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use this name' })); });
    await expect(named).resolves.toMatchObject({ displayName: 'Brave Fox 12', sessionId: first.sessionId, appMade: true });
    expect(screen.getByTestId('needs')).toHaveTextContent('null');
  });

  it('does not reuse a token issued before the answer, not even one still on its way', async () => {
    saveToken('old', Date.now() + 86_400_000, 'Ada', 'key');
    let finish!: (reply: Reply) => void;
    render(view);
    replies['/api/auth/guest'] = () => new Promise<Reply>(resolve => { finish = resolve; });
    const early = getGuestBearerToken('Lin', 'key');
    const { result } = await _ask();
    await act(async () => _answer('30'));
    await result;
    await act(async () => {
      finish({ body: { token: 'early', session: { sessionId: 's', displayName: 'Lin', expiresAt: Date.now() + 86_400_000 } } });
      await early;
    });
    replies['/api/auth/guest'] = () => ({ body: { token: 'fresh', session: { sessionId: 's', displayName: 'Lin', expiresAt: Date.now() + 86_400_000 } } });
    await expect(getGuestBearerToken('Lin', 'key')).resolves.toBe('fresh');
    await expect(getGuestBearerToken('Ada', 'key')).resolves.toBe('fresh');
  });

  it.each(['text_refused', 'name_not_allowed'])('gets the name step back on %s and keeps their key', async code => {
    const first = saveGuestSession('Ada');
    saveSafetyAnswer(code === 'name_not_allowed' ? '13_to_17' : 'adult');
    render(view);
    replies['/api/auth/guest'] = () => ({ status: 400, body: { error: 'No', code } });
    await act(async () => { await getGuestBearerToken('Ada', first.sessionId).catch(() => {}); });
    expect(screen.getByRole('dialog')).toHaveTextContent("You can't use that name. Try something else.");
    act(() => { guest.setGuestName('Brave Fox 12', false, true); });
    expect(loadGuestSession()?.sessionId).toBe(first.sessionId);
    act(() => { guest.openModal(); });
    expect(screen.getByRole('dialog')).not.toHaveTextContent("You can't use that name");
  });
});

describe('an account', () => {
  it('keeps its own saved answer over the one on the device', async () => {
    _signIn();
    saveSafetyAnswer('13_to_17');
    render(view);
    await waitFor(() => expect(safety.ageGroup).toBe('adult'));
    expect(_paths()).not.toContain('/api/safety/agree');
    await expect((await _ask()).result).resolves.toBe(true);
  });

  it('without an answer is asked for its own, whatever a guest answered on the device', async () => {
    _signIn();
    saveSafetyAnswer('adult');
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    await waitFor(() => expect(screen.getByTestId('needs')).toHaveTextContent('rules'));
    expect(safety.ageGroup).toBeNull();
    const { result } = await _ask();
    expect(_paths()).not.toContain('/api/safety/agree');
    await act(async () => _answer('15'));
    await expect(result).resolves.toBe(true);
    expect(_sent('/api/safety/agree')).toEqual([{ path: '/api/safety/agree', body: { ageGroup: '13_to_17', rulesVersion: 1 }, token: 'Bearer member-token' }]);
    expect(safety.ageGroup).toBe('13_to_17');
  });

  it('keeps its answer to itself, so the next account and the next guest are asked', async () => {
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    _signIn('parent');
    const app = render(view);
    const { result } = await _ask();
    await act(async () => _answer('41'));
    await expect(result).resolves.toBe(true);
    expect(loadSafetyAnswer()).toBeNull();

    _signIn('child');
    app.rerender(<GuestProvider><SafetyProvider><Probe /><GuestNameModal /></SafetyProvider></GuestProvider>);
    await waitFor(() => expect(screen.getByTestId('needs')).toHaveTextContent('rules'));
    expect(_sent('/api/safety/agree')).toHaveLength(1);

    mockSession = null;
    app.rerender(<GuestProvider><SafetyProvider><Probe /><GuestNameModal /></SafetyProvider></GuestProvider>);
    expect(screen.getByTestId('needs')).toHaveTextContent('rules');
  });

  it('is asked again when its own answer is out of date, whatever the device says', async () => {
    _signIn();
    saveSafetyAnswer('adult');
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, ageGroup: '13_to_17', needs: 'rules' } });
    render(view);
    await waitFor(() => expect(screen.getByTestId('needs')).toHaveTextContent('rules'));
    expect(safety.ageGroup).toBe('13_to_17');
    await _ask();
    expect(screen.getByRole('dialog', { name: 'Before you play' })).toBeVisible();
    expect(_paths()).not.toContain('/api/safety/agree');
  });

  it('without an answer is stopped by the under-13 stop on the device, and nothing is saved to it', async () => {
    _signIn();
    saveSafetyAnswer('under_13');
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    await waitFor(() => expect(screen.getByTestId('needs')).toHaveTextContent('refused'));
    await expect((await _ask()).result).resolves.toBe(false);
    expect(_paths()).not.toContain('/api/safety/agree');
  });

  it.each(['a guest', 'an account'])('with the form open sees the stop from another tab, and nothing of %s is saved', async who => {
    if (who === 'an account') _signIn();
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    const { result } = await _ask();
    saveSafetyAnswer('under_13');
    await act(async () => _answer('30'));
    await expect(result).resolves.toBe(false);
    expect(screen.getByTestId('needs')).toHaveTextContent('refused');
    expect(isRefusedOnDevice()).toBe(true);
    expect(_paths()).not.toContain('/api/safety/agree');
  });

  it('saves a child’s answer to the account that gave it', async () => {
    _signIn();
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    const { result } = await _ask();
    const open = jest.spyOn(HTMLDialogElement.prototype, 'showModal');
    await act(async () => _answer('11'));
    await expect(result).resolves.toBe(false);
    // Opening it again is what makes a screen reader read the new step.
    expect(open).toHaveBeenCalledTimes(1);
    expect(_sent('/api/safety/agree')[0].body).toEqual({ ageGroup: 'under_13', rulesVersion: 1 });
    // The next guest is stopped too.
    expect(isRefusedOnDevice()).toBe(true);
    expect(screen.getByRole('dialog')).toHaveTextContent("You can't play Literati.");
  });

  it.each(['never answers', 'fails'])('sees a message when the first check %s, and closing it ends every waiting action', async how => {
    jest.useFakeTimers();
    _signIn();
    let finish!: (reply: Reply) => void;
    replies['/api/safety/me'] = () => new Promise<Reply>(resolve => { finish = resolve; });
    render(view);
    const waiting = [await _ask(), await _ask()];
    await act(async () => { await jest.advanceTimersByTimeAsync(1_999); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { await jest.advanceTimersByTimeAsync(1); });
    expect(screen.getByRole('dialog')).toHaveTextContent('Checking your account. Trying again.');
    if (how === 'fails') await act(async () => finish(BUSY));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    for (const { result } of waiting) await expect(result).resolves.toBe(false);
    const asked = _paths().length;
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(_paths()).toHaveLength(asked);
  });

  it('lets several waiting actions go on after one answer', async () => {
    _signIn();
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    const waiting = [await _ask(), await _ask()];
    await act(async () => _answer('30'));
    for (const { result } of waiting) await expect(result).resolves.toBe(true);
    expect(_sent('/api/safety/agree')).toHaveLength(1);
  });

  it('goes on with the waiting action when a second answer is saved', async () => {
    _signIn();
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    const answers: Reply[] = [{ status: 400, body: { error: 'No' } }, { body: ADULT }];
    replies['/api/safety/agree'] = () => answers.shift()!;
    render(view);
    const { result } = await _ask();
    const settled = jest.fn();
    void result.then(settled);
    await act(async () => _answer('30'));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.");
    expect(settled).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'I agree' })); });
    await expect(result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('gets the form back with a message when saving fails after a wait', async () => {
    jest.useFakeTimers();
    _signIn();
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    const answers: Reply[] = [BUSY, { status: 401, body: { error: 'No' } }];
    replies['/api/safety/agree'] = () => answers.shift()!;
    render(view);
    const { result } = await _ask();
    await act(async () => _answer('30'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Checking your account. Trying again.');
    await act(async () => { await jest.advanceTimersByTimeAsync(3_000); });
    await expect(result).resolves.toBe(false);
    expect(screen.getByRole('dialog', { name: 'Before you play' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.");
  });

  it('that is suspended sees until when and whom to write to', async () => {
    _signIn();
    const expiresAt = Date.now() + 86_400_000;
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, restrictions: [
      { kind: 'suspended', expiresAt: Date.now() - 1 }, { kind: 'suspended', expiresAt },
    ] } });
    render(view);
    await expect((await _ask()).result).resolves.toBe(false);
    expect(screen.getByRole('dialog', { name: "You can't join rooms right now" })).toHaveTextContent(
      new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }).format(expiresAt));
    expect(screen.getByRole('link', { name: 'literati.support@gmail.com' })).toHaveAttribute('href', 'mailto:literati.support@gmail.com');
  });

  it('that was suspended is checked again on each try, and goes on once that is over', async () => {
    _signIn();
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, restrictions: [{ kind: 'suspended', expiresAt: null }] } });
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    await expect((await _ask()).result).resolves.toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    replies['/api/safety/me'] = () => ({ status: 403, body: { error: 'No' } });
    await expect((await _ask()).result).resolves.toBe(false);
    expect(screen.getByRole('dialog', { name: "You can't join rooms right now" })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    replies['/api/safety/me'] = () => ({ body: ADULT });
    await expect((await _ask()).result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(safety.ready).toBe(true);
  });

  it('that was suspended sees the known notice at once when the server cannot answer', async () => {
    _signIn();
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, restrictions: [{ kind: 'suspended', expiresAt: null }] } });
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    replies['/api/safety/me'] = () => BUSY;
    const asked = _sent('/api/safety/me').length;
    await expect((await _ask()).result).resolves.toBe(false);
    expect(screen.getByRole('dialog', { name: "You can't join rooms right now" })).toHaveTextContent('This lasts until we lift it.');
    expect(_sent('/api/safety/me')).toHaveLength(asked + 1);
  });

  it('hands over the guest key on each open, before it asks for its own state', async () => {
    const { sessionId } = saveGuestSession('Ada');
    _signIn();
    const first = render(view);
    await waitFor(() => expect(_paths()).toEqual(['/api/safety/merge-guest', '/api/safety/me']));
    expect(calls[0]).toMatchObject({ body: { guestRecoveryKey: sessionId }, token: 'Bearer member-token' });
    first.unmount();
    render(view);
    await waitFor(() => expect(_sent('/api/safety/merge-guest')).toHaveLength(2));
    await waitFor(() => expect(safety.ageGroup).toBe('adult'));
  });

  it('hands over the guest key right after a sign-in', async () => {
    saveGuestSession('Ada');
    const app = render(view);
    expect(_paths()).toEqual([]);
    _signIn();
    app.rerender(<GuestProvider><SafetyProvider><Probe /><GuestNameModal /></SafetyProvider></GuestProvider>);
    await waitFor(() => expect(_paths()).toEqual(['/api/safety/merge-guest', '/api/safety/me']));
  });

  it('without a guest key asks for no hand-over', async () => {
    _signIn();
    render(view);
    await waitFor(() => expect(_paths()).toEqual(['/api/safety/me']));
  });

  it('opens as usual after a failed hand-over and tries again on the next open', async () => {
    saveGuestSession('Ada');
    _signIn();
    replies['/api/safety/merge-guest'] = () => ({ status: 500, body: { error: 'No' } });
    const first = render(view);
    await waitFor(() => expect(safety.ageGroup).toBe('adult'));
    await expect((await _ask()).result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    first.unmount();
    render(view);
    await waitFor(() => expect(_sent('/api/safety/merge-guest')).toHaveLength(2));
    await waitFor(() => expect(safety.ageGroup).toBe('adult'));
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it.each([[503, 3_000], [429, 30_000]])('waits out a %i with one message and goes on by itself', async (status, wait) => {
    jest.useFakeTimers();
    _signIn();
    let failures = 2;
    replies['/api/safety/me'] = () => failures-- > 0 ? { status, body: { error: 'Busy', code: status === 503 ? 'safety_unavailable' : undefined } } : { body: ADULT };
    render(view);
    await act(async () => {});
    const { result } = await _ask();
    expect(screen.getByRole('dialog')).toHaveTextContent('Checking your account. Trying again.');
    const asked = _paths().length;
    await act(async () => { await jest.advanceTimersByTimeAsync(wait - 1); });
    expect(_paths()).toHaveLength(asked);
    await act(async () => { await jest.advanceTimersByTimeAsync(1); });
    await expect(result).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trackEvent).not.toHaveBeenCalled();
  });
});

describe('a change that waits for the one before it', () => {
  const _app = () => <GuestProvider><SafetyProvider><Probe /><GuestNameModal /></SafetyProvider></GuestProvider>;
  const _confirmBlock = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Block' })); });
  let app: ReturnType<typeof render>;
  let finish!: (reply: Reply) => void;

  async function _become(id: string | null) {
    if (id) _signIn(id);
    else mockSession = null;
    await act(async () => { app.rerender(_app()); });
  }
  const _finishFirst = (body: unknown = { blocked: false }) => act(async () => finish({ body }));

  beforeEach(async () => {
    saveGuestSession('Ada');
    saveSafetyAnswer('adult');
    const _hold = () => new Promise<Reply>(resolve => { finish = resolve; });
    replies['/api/safety/unblock'] = body => body!.playerId === 'first' ? _hold() : { body: { blocked: false } };
    replies['/api/safety/block'] = () => ({ body: { blocked: true } });
    replies['/api/safety/people'] = _hold;
    app = render(_app());
  });

  it.each([
    ['signs out', 'member', null],
    ['signs in as someone else', 'member', 'other'],
    ['goes from guest to account', null, 'member'],
  ])('is not sent and not reported as saved when the player %s', async (_how, before, after) => {
    await _become(before);
    let results!: Promise<boolean>[];
    await act(async () => { results = [safety.unblock('first'), safety.unblock('lee'), safety.block({ playerId: 'kim', name: 'Kim' })]; });
    await _confirmBlock();
    expect(safety.blocked).toEqual(new Set(['kim']));
    await _become(after);
    await _finishFirst();
    await expect(Promise.all(results.slice(1))).resolves.toEqual([false, false]);
    expect(_sent('/api/safety/unblock').map(call => call.body)).toEqual([{ playerId: 'first' }]);
    expect(_sent('/api/safety/block')).toEqual([]);
    expect(safety.blocked.size + safety.failedBlocks.size).toBe(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();

    // The next player's own changes go through as usual.
    await act(async () => { await expect(safety.unblock('lee')).resolves.toBe(true); });
    expect(_sent('/api/safety/unblock').at(-1)).toMatchObject({ body: { playerId: 'lee' }, token: after ? `Bearer ${after}-token` : 'Bearer fresh' });
  });

  it('is sent with the newest token of the same account', async () => {
    await _become('member');
    let result!: Promise<boolean>;
    await act(async () => { void safety.unblock('first'); result = safety.unblock('lee'); });
    mockSession = { ...mockSession!, access_token: 'renewed' };
    await act(async () => { app.rerender(_app()); });
    await _finishFirst();
    await expect(result).resolves.toBe(true);
    expect(_sent('/api/safety/unblock').map(call => call.token)).toEqual(['Bearer member-token', 'Bearer renewed']);
  });

  it('leaves the list of the next player alone when the answer comes late', async () => {
    await _become('member');
    let people!: Promise<unknown>;
    await act(async () => { people = safety.loadPeople().catch(() => 'dropped'); });
    await _become('other');
    await _finishFirst({ recent: [], blocked: [{ playerId: 'kim', name: 'Kim' }] });
    await expect(people).resolves.toBe('dropped');
    expect(safety.blocked.size).toBe(0);
  });

  it('does not count as saved for the next player, whose own block of the same person fails', async () => {
    await _become('member');
    replies['/api/safety/block'] = () => new Promise<Reply>(resolve => { finish = resolve; });
    await act(async () => { void safety.block({ playerId: 'kim', name: 'Kim' }); });
    await _confirmBlock();
    await _become('other');
    await act(async () => { void safety.block({ playerId: 'kim', name: 'Kim' }); });
    await _confirmBlock();
    replies['/api/safety/block'] = () => ({ status: 500, body: { error: 'No' } });
    await _finishFirst({ blocked: true });
    expect(_sent('/api/safety/block').map(call => call.token)).toEqual(['Bearer member-token', 'Bearer other-token']);
    expect([safety.blocked, safety.failedBlocks]).toEqual([new Set(), new Set(['kim'])]);
  });
});

describe('making a room', () => {
  const ROOM = { room: { code: 'ABC123', host_user_id: 'member' } };
  const _create = () => createRoom({ playerCount: 6, cardRemovalVariant: 'remove_7s' }, 'Ada', 'member-token');
  async function _guard() {
    let result!: Promise<unknown>;
    await act(async () => { result = safety.guard(_create); result.catch(() => {}); });
    return { result };
  }

  it('repeats only after the server said it could not check, and slows down on a 429', async () => {
    jest.useFakeTimers();
    const answers: Reply[] = [BUSY, { status: 429, body: { error: 'Slow down' } }, { body: ROOM }];
    replies['/api/rooms'] = () => answers.shift()!;
    render(view);
    const { result } = await _guard();
    expect(screen.getByRole('dialog')).toHaveTextContent('Checking your account. Trying again.');
    await act(async () => { await jest.advanceTimersByTimeAsync(3_000); });
    expect(_sent('/api/rooms')).toHaveLength(2);
    await act(async () => { await jest.advanceTimersByTimeAsync(29_999); });
    expect(_sent('/api/rooms')).toHaveLength(2);
    expect(screen.getByRole('dialog')).toHaveTextContent('Checking your account. Trying again.');
    await act(async () => { await jest.advanceTimersByTimeAsync(1); });
    await expect(result).resolves.toEqual(ROOM);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(jest.mocked(trackEvent).mock.calls.filter(([, failure]) => (failure as { status: number }).status === 503)).toEqual([]);
  });

  it('stops trying when the player closes the message', async () => {
    jest.useFakeTimers();
    replies['/api/rooms'] = () => BUSY;
    render(view);
    const { result } = await _guard();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); });
    await expect(result).resolves.toBeNull();
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(_sent('/api/rooms')).toHaveLength(1);
  });

  it.each([429, 500])('leaves a plain %i to the caller', async status => {
    replies['/api/rooms'] = () => ({ status, body: { error: 'No' } });
    render(view);
    await expect((await _guard()).result).rejects.toMatchObject({ status });
    expect(_sent('/api/rooms')).toHaveLength(1);
  });

  it('asks for the answer the server misses, then goes on', async () => {
    let missing = true;
    replies['/api/rooms'] = () => missing ? { status: 403, body: { error: 'No', code: 'rules_required' } } : { body: ROOM };
    render(view);
    const { result } = await _guard();
    missing = false;
    await act(async () => _answer('30'));
    await expect(result).resolves.toEqual(ROOM);
  });

  it.each([
    [{ code: 'suspended', until: null }, "You can't join rooms right now"],
    [{ code: 'under_13' }, "You can't play Literati."],
  ])('explains the refusal %j', async (body, text) => {
    replies['/api/rooms'] = () => ({ status: 403, body: { error: 'No', ...body } });
    render(view);
    await expect((await _guard()).result).resolves.toBeNull();
    expect(screen.getByRole('dialog')).toHaveTextContent(text);
  });
});

describe('what is off for an account', () => {
  beforeEach(() => _signIn());

  it.each([
    [[{ kind: 'voice', expiresAt: null }], { kind: 'voice', until: null }, null],
    [[{ kind: 'lines', expiresAt: null }], null, { kind: 'lines', until: null }],
    [[{ kind: 'voice', expiresAt: 5 }], null, null],
    // A suspension covers both.
    [[{ kind: 'voice', expiresAt: null }, { kind: 'suspended', expiresAt: null }], { kind: 'suspended', until: null }, { kind: 'suspended', until: null }],
  ])('reads %j', async (restrictions, voice, lines) => {
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, restrictions } });
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    expect(safety.restrictionOn('voice')).toEqual(voice);
    expect(safety.restrictionOn('lines')).toEqual(lines);
  });

  it('is asked for again before it is explained', async () => {
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    replies['/api/safety/me'] = () => ({ body: { ...ADULT, restrictions: [{ kind: 'voice', expiresAt: null }] } });
    let explained: boolean | undefined;
    await act(async () => { explained = await safety.explainVoiceOff(); });
    expect(explained).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Voice chat is off for you' })).toHaveTextContent('This lasts until we lift it.');
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    replies['/api/safety/me'] = () => ({ body: ADULT });
    await act(async () => { explained = await safety.explainVoiceOff(); });
    expect(explained).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  describe('when voice is known to be off', () => {
    const OFF = { ...ADULT, restrictions: [{ kind: 'voice', expiresAt: null }] };
    let finish!: (reply: Reply) => void;
    let explained: Promise<boolean>;
    beforeEach(async () => {
      replies['/api/safety/me'] = () => ({ body: OFF });
      render(view);
      await waitFor(() => expect(safety.loading).toBe(false));
      replies['/api/safety/me'] = () => new Promise(resolve => { finish = resolve; });
      await act(async () => { explained = safety.explainVoiceOff(); });
    });
    const _notice = () => screen.queryByRole('dialog', { name: 'Voice chat is off for you' });

    it('says so at once and brings the end up to date', async () => {
      expect(_notice()).toHaveTextContent('This lasts until we lift it.');
      await act(async () => finish({ body: { ...ADULT, restrictions: [{ kind: 'voice', expiresAt: Date.now() + 86_400_000 }] } }));
      expect(_notice()).not.toHaveTextContent('until we lift it');
      await expect(explained).resolves.toBe(true);
    });

    it('closes by itself when it is over by now', async () => {
      await act(async () => finish({ body: ADULT }));
      expect(_notice()).toBeNull();
      await expect(explained).resolves.toBe(false);
    });

    it.each([['still off', OFF], ['over', ADULT]])('stays closed once the player closed it, and starts nothing, when it is %s', async (_name, body) => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      await act(async () => finish({ body }));
      expect(_notice()).toBeNull();
      await expect(explained).resolves.toBe(true);
    });
  });

  it('claims no end while the end is not known', async () => {
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    let finish!: (reply: Reply) => void;
    replies['/api/safety/me'] = () => new Promise(resolve => { finish = resolve; });
    await act(async () => { void safety.showSuspension('member-token'); });
    const dialog = screen.getByRole('dialog', { name: "You can't join rooms right now" });
    expect(dialog).not.toHaveTextContent('This lasts');
    await act(async () => finish(BUSY));
    expect(dialog).not.toHaveTextContent('This lasts');
    await act(async () => { void safety.showSuspension('member-token'); });
    await act(async () => finish({ body: { ...ADULT, restrictions: [{ kind: 'suspended', expiresAt: null }] } }));
    expect(screen.getByRole('dialog')).toHaveTextContent('This lasts until we lift it.');
  });

  it('takes the notice away when the suspension is over by now, and leaves nothing waiting behind it', async () => {
    replies['/api/safety/me'] = () => ({ body: UNANSWERED });
    render(view);
    await waitFor(() => expect(safety.loading).toBe(false));
    const { result } = await _ask();
    let finish!: (reply: Reply) => void;
    replies['/api/safety/me'] = () => new Promise(resolve => { finish = resolve; });
    let over!: Promise<boolean>;
    await act(async () => { over = safety.showSuspension('member-token'); });
    expect(screen.getByRole('dialog', { name: "You can't join rooms right now" })).toBeVisible();
    await act(async () => finish({ body: ADULT }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await expect(over).resolves.toBe(true);
    await expect(result).resolves.toBe(false);
  });
});

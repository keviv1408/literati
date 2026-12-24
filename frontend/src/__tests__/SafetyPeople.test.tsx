import type { Session } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import SafetyPage from '@/app/safety/page';
import AndroidSafetyPage from '@/app/safety/page.android';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider } from '@/contexts/SafetyContext';
import { trackEvent } from '@/lib/analytics';
import { saveGuestSession } from '@/lib/guestSession';
import { i18n, type Language } from '@/lib/i18n';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));

let mockSession: Session | null = null;
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: mockSession, loading: false, displayName: null }),
}));

const calls: { path: string; body: unknown }[] = [];
let failing: string | null;
type People = { recent: { playerId: string; name: string; roomCode?: string }[]; blocked: { playerId: string; name: string }[] };
let people: People;
const PEOPLE = {
  recent: [
    { playerId: 'kim', name: 'Kim', roomCode: 'ABC123', lastSeenAt: '2026-12-20T10:00:00Z' },
    { playerId: 'gus', name: 'Gus', roomCode: 'XYZ789', lastSeenAt: '2026-12-19T10:00:00Z' },
  ],
  // One person can be here twice after a guest became an account.
  blocked: [{ playerId: 'sam-guest', name: 'Sam' }, { playerId: 'sam-account', name: 'Sam' }],
};
const _section = (name: string) => screen.getByRole('region', { name });
const _rows = (section: string) => within(_section(section)).queryAllByRole('listitem').map(row => within(row).getByRole('heading').textContent);
const _render = async (Page = SafetyPage) => {
  await act(async () => { render(<GuestProvider><SafetyProvider><Page /></SafetyProvider></GuestProvider>); });
};

const originalFetch = global.fetch;
beforeEach(() => {
  localStorage.clear();
  saveGuestSession('Ada');
  mockSession = null;
  failing = null;
  people = PEOPLE;
  calls.length = 0;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  AbortSignal.timeout ??= () => new AbortController().signal;
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path, body: init.body && JSON.parse(init.body as string) });
    const bodies: Record<string, unknown> = {
      '/api/safety/people': people,
      '/api/safety/block': { blocked: true },
      '/api/safety/unblock': { blocked: false },
      '/api/auth/guest': { token: 'guest-token', session: { expiresAt: Date.now() + 86_400_000 } },
    };
    const ok = path !== failing;
    return { ok, status: ok ? 200 : 500, json: async () => bodies[path] };
  }) as unknown as typeof fetch;
});
afterEach(async () => { global.fetch = originalFetch; await act(async () => { await i18n.changeLanguage('en'); }); });

it.each([['web', SafetyPage], ['Android', AndroidSafetyPage]])('lists recent and blocked people and links to the rules on %s', async (_build, Page) => {
  const errors = jest.spyOn(console, 'error');
  await _render(Page);
  expect(_rows('Recent people')).toEqual(['Kim', 'Gus']);
  expect(_rows('Blocked people')).toEqual(['Sam', 'Sam']);
  expect(screen.getByRole('link', { name: 'Community rules' })).toHaveAttribute('href', '/terms.html#community-rules');
  expect(errors).not.toHaveBeenCalled();
});

it('unblocks one entry and keeps the other one with the same name', async () => {
  await _render();
  people = { ...PEOPLE, blocked: PEOPLE.blocked.slice(1) };
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Unblock Sam' })[0]); });
  expect(calls).toContainEqual({ path: '/api/safety/unblock', body: { playerId: 'sam-guest' } });
  expect(_rows('Blocked people')).toEqual(['Sam']);
});

it('keeps a block that was made while the lists were loading again', async () => {
  await _render();
  const reply = jest.mocked(global.fetch).getMockImplementation()!;
  let finish = () => {};
  jest.mocked(global.fetch).mockImplementation(async (url, init) => {
    // The server made this list before the block of Kim.
    const answer = await reply(url, init);
    if (String(url).endsWith('/people')) await new Promise<void>(resolve => { finish = resolve; });
    return answer;
  });
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Unblock Sam' })[0]); });
  fireEvent.click(screen.getByRole('button', { name: 'Block Kim' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Block' })); });
  await act(async () => finish());
  expect(calls.at(-1)).toEqual({ path: '/api/safety/block', body: { playerId: 'kim' } });
  expect(_rows('Blocked people')).toContain('Kim');
});

it('shows the name the server gives again after Unblock', async () => {
  people = { recent: [{ playerId: 'sam', name: 'Quiet Otter 41' }], blocked: [{ playerId: 'sam', name: 'Sam' }] };
  await _render();
  expect(_rows('Recent people')).toEqual([]);
  people = { recent: [{ playerId: 'sam', name: 'Sam' }], blocked: [] };
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Unblock Sam' })); });
  expect(_rows('Recent people')).toEqual(['Sam']);
  expect(_rows('Blocked people')).toEqual([]);
  expect(calls.map(call => call.path).slice(-2)).toEqual(['/api/safety/unblock', '/api/safety/people']);
});

it('says so and brings the person back when Unblock fails', async () => {
  await _render();
  failing = '/api/safety/unblock';
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Unblock Sam' })[0]); });
  expect(screen.getByRole('alertdialog')).toHaveTextContent("Couldn't unblock this player. Try again.");
  expect(_rows('Blocked people')).toEqual(['Sam', 'Sam']);
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(calls.filter(call => call.path === '/api/safety/people')).toHaveLength(1);
  expect(trackEvent).not.toHaveBeenCalled();
});

it('moves someone from the recent list to the blocked one', async () => {
  await _render();
  fireEvent.click(screen.getByRole('button', { name: 'Block Kim' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Block' })); });
  expect(_rows('Recent people')).toEqual(['Gus']);
  expect(_rows('Blocked people')).toEqual(['Sam', 'Sam', 'Kim']);
});

it('can try again after the lists did not load', async () => {
  failing = '/api/safety/people';
  await _render();
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list.");
  failing = null;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(_rows('Recent people')).toEqual(['Kim', 'Gus']);
  expect(trackEvent).not.toHaveBeenCalled();
});

it('shows a new visitor the rules and asks the server nothing', async () => {
  localStorage.clear();
  await _render();
  expect(_section('Recent people')).toHaveTextContent('Nobody yet.');
  expect(_section('Blocked people')).toHaveTextContent("You haven't blocked anyone.");
  expect(calls).toEqual([]);
});

it.each<Language>(['en', 'ja', 'fr', 'es', 'pt-BR'])('names every control in %s', async language => {
  await act(async () => { await i18n.changeLanguage(language); });
  await _render();
  const controls = [...screen.getAllByRole('button'), ...screen.getAllByRole('link')];
  expect(controls.length).toBeGreaterThan(7);
  for (const control of controls) expect(control).toHaveAccessibleName(/^(?!.*safety\.).+$/);
});

it('keeps the lists it has when loading them again fails, and says so until it works', async () => {
  await _render();
  failing = '/api/safety/people';
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Unblock Sam' })[0]); });
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list.");
  expect(_rows('Recent people')).toEqual(['Kim', 'Gus']);
  expect(_rows('Blocked people')).toEqual(['Sam']);
  failing = null;
  people = { ...PEOPLE, blocked: PEOPLE.blocked.slice(1) };
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Unblock Sam' })); });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('offers a report only for someone from a room of the last 30 days, with that room', async () => {
  people = { recent: PEOPLE.recent, blocked: [{ playerId: 'kim', name: 'Kim' }, { playerId: 'sam', name: 'Sam' }] };
  await _render();
  const blocked = within(_section('Blocked people'));
  expect(blocked.queryByRole('button', { name: 'Report Sam' })).toBeNull();
  fireEvent.click(blocked.getByRole('button', { name: 'Report Kim' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Their name' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Hate' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send report' })); });
  expect(calls.at(-1)).toEqual({ path: '/api/safety/reports', body: { playerId: 'kim', roomCode: 'ABC123', kind: 'name', reason: 'hate' } });
});

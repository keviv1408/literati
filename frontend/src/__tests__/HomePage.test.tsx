/**
 * @jest-environment jsdom
 */

import React from 'react';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import * as Account from '@/contexts/AccountContext';
import * as Safety from '@/contexts/SafetyContext';
import type { Session } from '@supabase/supabase-js';
import Home from '@/app/page';
import { ApiError } from '@/lib/api';
import { saveSafetyAnswer } from '@/lib/safetyAnswer';
import guideStyles from '@/components/home/Guide.module.css';

const mockPush = jest.fn();
const mockEnsureGuestName = jest.fn();
const mockGetReturningRoom = jest.fn();
const mockCreatePrivateLobby = jest.fn();
const mockCreateRoom = jest.fn();
let mockGuest: { displayName: string; sessionId: string; placeholder?: boolean } | null = null;
const mockSetGuestName = jest.fn();
const mockOpenNameStep = jest.fn();
const mockClearGuest = jest.fn();

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));

jest.mock('@/hooks/useGuestSession', () => ({
  useGuestSession: () => ({
    guestSession: mockGuest,
    hasName: !!mockGuest,
    ensureGuestName: mockEnsureGuestName,
  }),
}));

jest.mock('@/contexts/GuestContext', () => ({
  useGuest: () => ({ clearGuest: mockClearGuest, openModal: mockOpenNameStep, setGuestName: mockSetGuestName, guestSession: mockGuest }),
}));

jest.mock('@/lib/safetyApi', () => ({
  ...jest.requireActual('@/lib/safetyApi'),
  getSuggestedNames: async () => ['Quiet Otter 41', 'Brave Fox 12'],
}));

jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  HTTP_API_URL: 'http://api.test',
  getReturningRoom: (...args: unknown[]) => mockGetReturningRoom(...args),
  createRoom: (...args: unknown[]) => mockCreateRoom(...args),
}));

jest.mock('@/components/CreateRoomModal', () => ({
  __esModule: true,
  default: jest.requireActual('@/components/CreateRoomModal').default,
  createPrivateLobby: (...args: unknown[]) => mockCreatePrivateLobby(...args),
}));

beforeEach(() => {
  mockGuest = null;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

// "Play with bots" is on the page twice: at the top and under the guide.
const _hero = () => within(screen.getByRole('heading', { level: 1 }).closest('section')!);

describe('Home wake-up notice', () => {
  const originalFetch = global.fetch;
  let resolveHealth: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    global.fetch = jest.fn(
      () => new Promise<Response>((resolve) => {
        resolveHealth = () => resolve({ ok: true } as Response);
      }),
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
  });

  it('pings /health on mount', () => {
    render(<Home />);
    expect(global.fetch).toHaveBeenCalledWith('http://api.test/health');
  });

  it('shows the tutorial link without advertising the avatar demo', () => {
    render(<Home />);
    expect(screen.getByRole('link', { name: /start the tutorial/i })).toBeVisible();
    expect(screen.queryByRole('link', { name: /preview avatar animations/i })).toBeNull();
  });

  it('shows the notice only once the health ping has been slow', async () => {
    render(<Home />);
    expect(screen.queryByRole('status')).toBeNull();

    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(screen.getByRole('status')).toHaveTextContent(/waking up the table/i);

    await act(async () => {
      resolveHealth();
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('never shows the notice when the ping answers quickly', async () => {
    render(<Home />);

    await act(async () => {
      resolveHealth();
    });
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('Home entry points', () => {
  const originalFetch = global.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.FRONTEND_URL;
    delete process.env.NEXT_PUBLIC_BUILD_TARGET;
    global.fetch = jest.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('opens phone setup from the homepage header and returns focus on Escape', () => {
    render(<Home />);
    const navigation = screen.getByRole('navigation', { name: 'Main navigation' });
    const phone = within(navigation).getByRole('button', { name: 'Play on phone' });
    expect(phone.textContent).toBe('');
    expect(phone).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(phone);
    const panel = screen.getByRole('region', { name: 'Play on phone' });
    expect(within(panel).getByText(/Add to Home Screen/)).toBeVisible();
    expect(within(panel).getByText('Coming soon to Google Play.')).toBeVisible();
    const close = within(panel).getByRole('button', { name: 'Close' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(close, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Play on phone' })).toBeNull();
    expect(phone).toHaveFocus();
    expect(phone).toHaveAttribute('aria-expanded', 'false');
  });

  it('offers guests language and sign-in in the profile menu', () => {
    render(<Home />);
    const trigger = screen.getByRole('button', { name: 'Profile' });
    expect(trigger.querySelector('[data-creature]')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeVisible();
    expect(screen.getByRole('slider', { name: 'Game volume' })).toBeVisible();
    expect(screen.queryByText(/spoken taunts/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Profile' })).toBeNull();
    expect(screen.getByRole('button', { name: /Google/ })).toBeVisible();
  });

  it('opens the profile and announces an unsuccessful sign-in return', () => {
    window.history.replaceState({}, '', '/?signin=failed');
    render(<Home />);
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-in didn’t finish');
    expect(window.location.search).toBe('');
  });

  it.each([
    ['avatar-13', 'sly'],
    ['avatar-14', 'mango'],
    ['avatar-15', 'agent-hue'],
    ['avatar-16', 'sir-stretchalot'],
  ])('shows equipped %s on the profile button and in the open menu', async (avatarId, creature) => {
    const account = jest.spyOn(Account, 'useAccount').mockReturnValue({
      session: { user: { id: 'account-id' }, access_token: 'account-token' } as Session, displayName: 'Ada', loading: false,
    });
    const profile = jest.spyOn(Account, 'useAccountProfile').mockReturnValue({
      profile: { avatar_id: avatarId, display_name: 'Ada', default_language: 'en', nickname_suggestion: null },
      failed: false, retry: jest.fn(), save: jest.fn(),
    });
    try {
      mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
      await act(async () => { render(<Home />); });
      const trigger = screen.getByRole('button', { name: 'Profile' });
      const portrait = `img[src="/creatures/platform/${creature}.webp"]`;
      expect(trigger.querySelector(portrait)).toBeVisible();
      fireEvent.click(trigger);
      expect(document.querySelector(`#home-profile ${portrait}`)).toBeVisible();
    } finally {
      account.mockRestore();
      profile.mockRestore();
    }
  });

  it('offers Google sign-in from the Android profile', () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    render(<Home />);
    fireEvent.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeVisible();
    expect(screen.getByRole('slider', { name: 'Game volume' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Profile' })).toBeNull();
  });

  it('links a signed-in player to the profile inside the Android app', () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    const account = jest.spyOn(Account, 'useAccount').mockReturnValue({
      session: { user: { id: 'account-id' }, access_token: 'account-token' } as Session,
      displayName: 'Ada',
      loading: false,
    });
    try {
      render(<Home />);
      fireEvent.click(screen.getByRole('button', { name: 'Profile' }));
      expect(screen.getByRole('link', { name: 'Profile' })).toHaveAttribute('href', '/settings.html');
      expect(screen.getByRole('link', { name: 'My stats' })).toHaveAttribute('href', '/stats.html');
      expect(screen.getByRole('link', { name: 'Safety' })).toHaveAttribute('href', '/safety.html');
    } finally {
      account.mockRestore();
    }
  });

  it('starts a Hard bot game with the signed-in account even when a guest identity exists', async () => {
    mockGuest = { displayName: 'Old guest', sessionId: 'old-key' };
    const account = jest.spyOn(Account, 'useAccount').mockReturnValue({
      session: { user: { id: 'account-id' }, access_token: 'account-token' } as Session,
      displayName: 'Ada',
      loading: false,
    });
    const profile = jest.spyOn(Account, 'useAccountProfile').mockReturnValue({
      profile: { avatar_id: 'avatar-3', display_name: 'Ada', default_language: 'en' },
      failed: false, retry: jest.fn(), save: jest.fn(),
    });
    try {
      mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
      mockCreatePrivateLobby.mockResolvedValue({ code: 'ABC123' });
      await act(async () => { render(<Home />); });
      const nav = within(screen.getByRole('navigation', { name: 'Main navigation' }));
      expect(nav.queryByRole('button', { name: 'Sign out' })).toBeNull();
      const trigger = nav.getByRole('button', { name: 'Profile' });
      expect(trigger.querySelector('[data-creature="frog"]')).toBeInTheDocument();
      fireEvent.click(trigger);
      expect(nav.getByText('Ada')).toBeVisible();
      expect(nav.getByText('Signed in')).toBeVisible();
      expect(nav.getByRole('link', { name: 'Profile' })).toHaveAttribute('href', '/settings');
      expect(nav.getByRole('link', { name: 'My stats' })).toHaveAttribute('href', '/stats');
      expect(nav.getByRole('button', { name: 'Sign out' })).toBeEnabled();
      expect(nav.queryByTestId('avatar-picker')).toBeNull();
      expect(nav.queryByText('Custom taunts')).toBeNull();
      fireEvent.keyDown(trigger, { key: 'Escape' });
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await act(async () => { fireEvent.click(within(document.getElementById('full-tutorial')!).getByRole('button', { name: 'Play with bots' })); });
      expect(mockCreatePrivateLobby).toHaveBeenCalledWith(6, 'Ada', {
        bearerToken: 'account-token', recoveryKey: null, startWithBots: true, botDifficulty: 'hard',
      });
      expect(mockPush).toHaveBeenCalledWith('/room/ABC123');
    } finally {
      mockGuest = null;
      account.mockRestore();
      profile.mockRestore();
    }
  });

  it('paints the home fan and the guide from the small sheet, not the whole deck', () => {
    const { container } = render(<Home />);
    const fronts = Array.from(container.querySelectorAll<HTMLElement>(`.${guideStyles.front}`));
    expect(fronts.map(front => front.style.backgroundSize)).toEqual(Array(9).fill('400% 200%'));
    const [king, queen, ace, ...lesson] = fronts.map(front => front.style.backgroundPosition);
    expect([king, queen, ace]).toEqual(['100% 100%', `${200 / 3}% 100%`, '0% 0%']);
    expect(lesson).toEqual(['0% 0%', `${100 / 3}% 0%`, `${200 / 3}% 0%`, '100% 0%', '0% 100%', `${100 / 3}% 100%`]);
  });

  it('offers a clear way to create a private room', () => {
    render(<Home />);
    expect(screen.getByRole('button', { name: /Play now!/ })).toBeInTheDocument();
    expect(screen.queryByText(/Find Online Match/)).toBeNull();
    expect(screen.queryByText(/Spectate Live Games/)).toBeNull();
    expect(screen.queryByText('Spectators')).toBeNull();
    expect(screen.queryByText('Smart Bots')).toBeNull();
    expect(screen.getByText('Remember Literature, also called Fish or Canadian Fish? Play a hand with bots, or start a private room and send the link to friends. They can join as guests.')).toBeVisible();
    expect(screen.getByText('Learn to ask and declare in under 5 minutes.')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Play Literature online', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /short tutorial/i })).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(10);
    expect(screen.queryByRole('link', { name: 'How to play' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Scroll to learn the game' })).toHaveAttribute('href', '#lesson-1');
    expect(screen.queryByTitle(/tutorial video/i)).toBeNull();
    expect(screen.getByRole('link', { name: /start the tutorial/i })).toHaveAttribute('href', '/tutorial');
  });

  it('starts a game with bots from the first screen', async () => {
    mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
    mockCreatePrivateLobby.mockResolvedValue({ code: 'ABC123' });
    mockSetGuestName.mockReturnValueOnce({ displayName: 'Guest', sessionId: 'guest-1', placeholder: true });
    render(<Home />);
    const hero = _hero();
    expect(hero.getAllByRole('button').slice(0, 2).map(button => button.textContent)).toEqual(['Play now!', 'Play with bots']);
    await act(async () => { fireEvent.click(hero.getByRole('button', { name: 'Play with bots' })); });
    expect(mockCreatePrivateLobby).toHaveBeenCalledWith(6, 'Guest', expect.objectContaining({ startWithBots: true, botDifficulty: 'hard' }));
    expect(mockPush).toHaveBeenCalledWith('/room/ABC123');
  });

  it('says once, and where the button is, that the game with bots did not start', async () => {
    mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
    mockCreatePrivateLobby.mockRejectedValueOnce(new Error('offline'));
    mockSetGuestName.mockReturnValueOnce({ displayName: 'Guest', sessionId: 'guest-1', placeholder: true });
    render(<Home />);
    await act(async () => { fireEvent.click(_hero().getByRole('button', { name: 'Play with bots' })); });
    expect(_hero().getByRole('alert')).toHaveTextContent('Could not start the game. Try again.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getAllByText('Could not start the game. Try again.')).toHaveLength(2);
    expect(_hero().getByRole('button', { name: 'Play with bots' })).toBeEnabled();
  });

  it('keeps the other ways to play off while the game with bots starts', async () => {
    mockGuest = { displayName: 'Mira', sessionId: 'guest-1' };
    mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
    let fail!: (reason: Error) => void;
    mockCreatePrivateLobby.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    render(<Home />);
    await act(async () => {});
    const hero = _hero();
    fireEvent.click(hero.getByRole('button', { name: 'Play with bots' }));
    expect(hero.getByRole('button', { name: 'Starting your game…' })).toBeDisabled();
    expect(hero.getByRole('button', { name: 'Play now!' })).toBeDisabled();
    expect(hero.getByRole('button', { name: 'Join room' })).toBeDisabled();
    await act(async () => fail(new Error('offline')));
    for (const name of ['Play with bots', 'Play now!', 'Join room']) expect(hero.getByRole('button', { name })).toBeEnabled();
  });

  it('does not offer the room of the game that is just starting', async () => {
    mockGuest = { displayName: 'Mira', sessionId: 'guest-1' };
    mockGetReturningRoom.mockResolvedValueOnce({ room: null, hosting: false })
      .mockResolvedValue({ room: { code: 'ABC123', destination: 'lobby' }, hosting: true });
    mockCreatePrivateLobby.mockReturnValueOnce(new Promise(() => {}));
    render(<Home />);
    await act(async () => {});
    fireEvent.click(_hero().getByRole('button', { name: 'Play with bots' }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(_hero().getByRole('button', { name: 'Starting your game…' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Return to lobby/ })).toBeNull();
  });

  it('asks a guest who only played with bots for a name before they host friends', async () => {
    mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
    mockCreatePrivateLobby.mockResolvedValue({ code: 'ABC123' });
    const guest = { displayName: 'Guest', sessionId: 'guest-1', placeholder: true };
    mockSetGuestName.mockReturnValueOnce(guest);
    window.localStorage.clear();
    const { unmount } = render(<Home />);
    try {
      await act(async () => { fireEvent.click(_hero().getByRole('button', { name: 'Play with bots' })); });
      expect(mockSetGuestName).toHaveBeenCalledWith('Guest', true);
      expect(mockEnsureGuestName).not.toHaveBeenCalled();

      unmount();
      mockGuest = guest;
      await act(async () => { render(<Home />); });
      let name!: (session: typeof guest) => void;
      mockEnsureGuestName.mockReturnValueOnce(new Promise(resolve => { name = resolve; }));
      fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
      expect(mockEnsureGuestName).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => { name(guest); });
      expect(screen.getByRole('dialog')).toBeVisible();
    } finally {
      mockGuest = null;
    }
  });

  it.each([
    ['  abc123  ', '/room/ABC123'],
    [' https://literationline.com/room/def456 ', '/room/DEF456'],
    ['http://localhost/room/ghi789', '/room/GHI789'],
    ['http://localhost/room/ghi789?invite=1', '/room/GHI789?invite=1'],
  ])('opens the player lobby for %s', (input, path) => {
    render(<Home />);

    _submitJoin(input);

    expect(mockPush).toHaveBeenCalledWith(path);
    expect(mockEnsureGuestName).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('opens the Android lobby when given a public invite', () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    render(<Home />);

    _submitJoin('https://literationline.com/room/abc123');

    expect(mockPush).toHaveBeenCalledWith('/?room=ABC123');
  });

  it('opens a player invite from the configured Android deployment', () => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    process.env.FRONTEND_URL = 'https://cards.example.org:8443';
    render(<Home />);

    _submitJoin('https://cards.example.org:8443/room/abc123');
    expect(mockPush).toHaveBeenCalledWith('/?room=ABC123');
  });

  it.each([
    'https://cards.example.org/room/ABC123',
    'https://cards.example.org.evil.example:8443/room/ABC123',
    'http://localhost/room/ABC123',
  ])('rejects an invite outside the configured Android origin: %s', (invite) => {
    process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
    process.env.FRONTEND_URL = 'https://cards.example.org:8443';
    render(<Home />);

    expect(_submitJoin(invite)).toHaveAttribute('aria-invalid', 'true');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'ABC12',
    'AB C12',
    'ſBC123',
    '/room/ABC123',
    'https://example.com/room/ABC123',
    'https://literationline.com.example.com/room/ABC123',
    'https://user@literationline.com/room/ABC123',
    'https://literationline.com/room/ABC12',
    'https://literationline.com/spectate/ABC123',
    'https://literationline.com/room/ABC123?spectate=1',
    'https://literationline.com/room/ABC123?role=spectator&invite=1',
    'https://literationline.com/live/../room/ABC123',
  ])('shows an inline error without navigating for %s', (input) => {
    render(<Home />);

    const field = _submitJoin(input);

    expect(screen.getByRole('alert')).toHaveTextContent(/room code or invite link/i);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(/room code or invite link/i);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockEnsureGuestName).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Home room recovery', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn(() => Promise.resolve({ ok: true })) as unknown as typeof fetch;
    mockGuest = { displayName: 'Ada', sessionId: 'current' };
    mockGetReturningRoom.mockReset();
    mockCreateRoom.mockReset();
    mockPush.mockClear();
  });

  afterEach(() => {
    mockGuest = null;
    global.fetch = originalFetch;
  });

  it('keeps the chosen player count when a late check offers the host their game', async () => {
    let resolve!: (value: unknown) => void;
    mockGetReturningRoom.mockReturnValue(new Promise(done => { resolve = done; }));
    render(<Home />);
    fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
    const picker = within(screen.getByRole('dialog', { name: 'Create Private Room' }));
    fireEvent.click(picker.getByLabelText('8 players'));
    expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
    await act(async () => resolve({ room: { code: 'ABC123', destination: 'game' }, hosting: true }));
    expect(picker.getByLabelText('8 players')).toBeChecked();
    expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(picker.getByRole('button', { name: /Resume game · ABC123/ }));
    expect(mockPush).toHaveBeenCalledWith('/game/ABC123');
  });

  it('keeps a dismissed picker closed when the lookup finishes', async () => {
    let resolve!: (value: unknown) => void;
    mockGetReturningRoom.mockReturnValue(new Promise(done => { resolve = done; }));
    render(<Home />);
    fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => resolve({ room: null, hosting: false }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('retries from the picker and asks before creating from a non-host seat', async () => {
    mockGetReturningRoom.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ room: { code: 'JOIN02', destination: 'game' }, hosting: false });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      render(<Home />);
      fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
      const picker = within(screen.getByRole('dialog'));
      fireEvent.click(picker.getByLabelText('8 players'));
      const retry = await picker.findByRole('button', { name: /Retry/ });
      expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
      fireEvent.click(retry);
      expect(await picker.findByRole('button', { name: /Resume game/ })).toBeVisible();
      fireEvent.click(picker.getByRole('button', { name: 'Create Room' }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(mockCreateRoom).not.toHaveBeenCalled();
      expect(picker.getByLabelText('8 players')).toBeChecked();
      expect(mockPush).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it('offers a Create conflict even if an older background refresh finishes later', async () => {
    let resolve!: (value: unknown) => void;
    mockGetReturningRoom.mockResolvedValueOnce({ room: null, hosting: false })
      .mockReturnValueOnce(new Promise(done => { resolve = done; }));
    mockCreateRoom.mockRejectedValueOnce(new ApiError(409, 'Conflict', {
      existingRoom: { code: 'HOST01', status: 'waiting' },
    }));
    await act(async () => { render(<Home />); });
    fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
    const picker = within(screen.getByRole('dialog'));
    act(() => { window.dispatchEvent(new Event('focus')); });
    fireEvent.click(picker.getByLabelText('8 players'));
    fireEvent.click(picker.getByRole('button', { name: 'Create Room' }));
    expect(await picker.findByRole('button', { name: /Return to lobby · HOST01/ })).toBeVisible();
    await act(async () => resolve({ room: null, hosting: false }));
    expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
    expect(picker.getByLabelText('8 players')).toBeChecked();
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(picker.getByRole('button', { name: /Return to lobby/ }));
    expect(mockPush).toHaveBeenCalledWith('/room/HOST01');
  });

  it('offers both the recent game and the distinct owned lobby', async () => {
    mockGetReturningRoom.mockResolvedValue({
      room: { code: 'JOIN02', destination: 'game' }, hosting: true, hostedLobby: 'HOST01',
    });
    render(<Home />);
    expect(await screen.findByRole('button', { name: /Return to game · JOIN02/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Play now!/ })).toBeNull();
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /Return to hosted lobby · HOST01/ }));
    expect(mockPush).toHaveBeenCalledWith('/room/HOST01');
    confirm.mockRestore();
  });

  it('retains the current game when Create discovers a different hosted lobby', async () => {
    mockGetReturningRoom.mockResolvedValue({ room: { code: 'JOIN02', destination: 'game' }, hosting: false });
    mockCreateRoom.mockRejectedValueOnce(new ApiError(409, 'Conflict', {
      existingRoom: { code: 'HOST01', status: 'waiting' },
    }));
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      render(<Home />);
      await screen.findByRole('button', { name: /Return to game · JOIN02/ });
      fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
      const picker = within(screen.getByRole('dialog'));
      fireEvent.click(picker.getByLabelText('8 players'));
      fireEvent.click(picker.getByRole('button', { name: 'Create Room' }));
      expect(await picker.findByRole('button', { name: /Return to hosted lobby · HOST01/ })).toBeEnabled();
      expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
      expect(picker.getByLabelText('8 players')).toBeChecked();
      expect(mockPush).not.toHaveBeenCalled();
      fireEvent.click(picker.getByRole('button', { name: /Resume game · JOIN02/ }));
      expect(mockPush).toHaveBeenCalledWith('/game/JOIN02');
    } finally {
      confirm.mockRestore();
    }
  });

  it('immediately rechecks a conflict without a room and can retry without losing the known seat', async () => {
    const room = { code: 'JOIN02', destination: 'game' };
    let finishOldCheck!: (value: unknown) => void;
    let failConflictCheck!: (error: Error) => void;
    mockGetReturningRoom.mockResolvedValueOnce({ room, hosting: false })
      .mockReturnValueOnce(new Promise(resolve => { finishOldCheck = resolve; }))
      .mockReturnValueOnce(new Promise((_, reject) => { failConflictCheck = reject; }))
      .mockResolvedValueOnce({ room, hosting: true, hostedLobby: 'HOST01' });
    mockCreateRoom.mockRejectedValueOnce(new ApiError(409, 'Conflict'));
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      render(<Home />);
      await screen.findByRole('button', { name: /Return to game · JOIN02/ });
      fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
      const picker = within(screen.getByRole('dialog'));
      fireEvent.click(picker.getByLabelText('8 players'));
      act(() => { window.dispatchEvent(new Event('focus')); });
      await act(async () => { fireEvent.click(picker.getByRole('button', { name: 'Create Room' })); });
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(3);
      await act(async () => finishOldCheck({ room: null, hosting: false }));
      expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
      expect(picker.getByRole('button', { name: /Resume game · JOIN02/ })).toBeEnabled();

      await act(async () => failConflictCheck(new Error('Offline')));
      expect(picker.getByRole('button', { name: /Resume game · JOIN02/ })).toBeEnabled();
      fireEvent.click(picker.getByRole('button', { name: /Retry/ }));
      expect(await picker.findByRole('button', { name: /Return to hosted lobby · HOST01/ })).toBeEnabled();
      expect(picker.getByRole('button', { name: /Resume game · JOIN02/ })).toBeEnabled();
      expect(picker.getByLabelText('8 players')).toBeChecked();
      expect(picker.getByRole('button', { name: 'Create Room' })).toBeDisabled();
      expect(mockPush).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  describe('when a lookup hangs', () => {
    const room = { code: 'ABC123', destination: 'lobby' };
    let visibility: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    });

    afterEach(() => {
      visibility.mockRestore();
      jest.useRealTimers();
    });

    async function _wait(ms: number) {
      await act(async () => { jest.advanceTimersByTime(ms); });
    }

    async function _returnToTab() {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
      });
    }

    function _signal(call: number): AbortSignal {
      return mockGetReturningRoom.mock.calls[call][4];
    }

    it('offers a working Retry after 60 seconds', async () => {
      mockGetReturningRoom.mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce({ room, hosting: false });
      render(<Home />);
      await _wait(59_999);
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Join room' })).toBeDisabled();
      expect(_hero().getByRole('button', { name: 'Play with bots' })).toBeDisabled();

      await _wait(1);
      const retry = screen.getByRole('button', { name: /Retry/ });
      expect(_signal(0).reason.name).toBe('TimeoutError');
      expect(_hero().getByRole('button', { name: 'Play with bots' })).toBeEnabled();
      await act(async () => { fireEvent.click(retry); });
      expect(screen.getByRole('button', { name: /Return to lobby · ABC123/ })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Join room' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(2);
    });

    it('joins a running lookup when the window only regains focus', async () => {
      mockGetReturningRoom.mockReturnValue(new Promise(() => {}));
      render(<Home />);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(1);
      expect(_signal(0).aborted).toBe(false);
    });

    it.each([
      ['visibility first', ['visibilitychange', 'focus']],
      ['focus first', ['focus', 'visibilitychange']],
    ])('replaces a running lookup once on return from the background: %s', async (_order, events) => {
      mockGetReturningRoom.mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce({ room, hosting: false })
        .mockReturnValue(new Promise(() => {}));
      async function _return() {
        await act(async () => {
          for (const name of events) (name === 'focus' ? window : document).dispatchEvent(new Event(name));
        });
      }
      render(<Home />);
      visibility.mockReturnValue('hidden');
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(_signal(0).aborted).toBe(false);

      visibility.mockReturnValue('visible');
      await _return();
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(2);
      expect(_signal(0).reason.name).toBe('AbortError');
      expect(screen.getByRole('button', { name: /Return to lobby · ABC123/ })).toBeEnabled();

      await _return();
      const live = mockGetReturningRoom.mock.calls.slice(2).filter(call => !call[4].aborted);
      expect(live).toHaveLength(1);
      expect(screen.getByRole('button', { name: /Return to lobby · ABC123/ })).toBeEnabled();
    });

    it('gives the restarted lookup its own 60 seconds', async () => {
      mockGetReturningRoom.mockReturnValue(new Promise(() => {}));
      render(<Home />);
      await _wait(50_000);
      await _returnToTab();
      await _wait(59_999);
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
      await _wait(1);
      expect(screen.getByRole('button', { name: /Retry/ })).toBeEnabled();
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(2);
    });

    it('keeps the known room through a hung refresh and checks again later', async () => {
      mockGetReturningRoom.mockResolvedValueOnce({ room, hosting: false })
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce({ room: null, hosting: false });
      render(<Home />);
      await _wait(0);
      await _wait(15_000);
      await _wait(60_000);
      expect(screen.getByRole('button', { name: /Return to lobby · ABC123/ })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Join room' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();

      await _wait(15_000);
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(3);
      expect(_signal(1).reason.name).toBe('TimeoutError');
      expect(screen.queryByRole('button', { name: /Return to lobby/ })).toBeNull();
    });

    it('keeps the newest answer when a lookup from before the background answers last', async () => {
      let resolveOld!: (value: unknown) => void;
      mockGetReturningRoom.mockResolvedValueOnce({ room, hosting: true })
        .mockReturnValueOnce(new Promise(done => { resolveOld = done; }))
        .mockResolvedValueOnce({ room: null, hosting: false });
      render(<Home />);
      await _wait(0);
      await _wait(15_000);
      visibility.mockReturnValue('hidden');
      await _wait(90_000);
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue('visible');
      await _returnToTab();
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('button', { name: /Play now!/ })).toBeEnabled();
      await act(async () => resolveOld({ room, hosting: true }));
      expect(screen.queryByRole('button', { name: /Return to lobby/ })).toBeNull();
    });

    it('cancels the old lookup when the player changes, retries or leaves', async () => {
      mockGetReturningRoom.mockReturnValue(new Promise(() => {}));
      const { rerender, unmount } = render(<Home />);
      mockGuest = { displayName: 'Bo', sessionId: 'next' };
      rerender(<Home />);
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(2);
      expect(_signal(0).reason.name).toBe('AbortError');

      await _wait(60_000);
      await _returnToTab();
      fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
      expect(mockGetReturningRoom).toHaveBeenCalledTimes(4);
      expect(_signal(2).reason.name).toBe('AbortError');
      expect(_signal(3).aborted).toBe(false);

      unmount();
      expect(_signal(3).reason.name).toBe('AbortError');
    });

    it('starts over with a renewed account token', async () => {
      const account = jest.spyOn(Account, 'useAccount');
      function _signIn(token: string) {
        account.mockReturnValue({
          session: { user: { id: 'account-id' }, access_token: token } as Session, displayName: 'Ada', loading: false,
        });
      }
      const profile = jest.spyOn(Account, 'useAccountProfile').mockReturnValue({
        profile: { avatar_id: 'avatar-3', display_name: 'Ada', default_language: 'en', nickname_suggestion: null },
        failed: false, retry: jest.fn(), save: jest.fn(),
      });
      try {
        _signIn('old-token');
        mockGetReturningRoom.mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValueOnce({ room, hosting: false });
        const { rerender } = render(<Home />);
        _signIn('new-token');
        await act(async () => { rerender(<Home />); });
        expect(_signal(0).reason.name).toBe('AbortError');
        expect(mockGetReturningRoom.mock.calls.map(call => call[3])).toEqual(['old-token', 'new-token']);
        expect(screen.getByRole('button', { name: /Return to lobby/ })).toBeEnabled();
      } finally {
        account.mockRestore();
        profile.mockRestore();
      }
    });

    it.each(['with bots', 'with friends'])('never repeats a slow request to create a room %s', async kind => {
      mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
      mockCreatePrivateLobby.mockReset().mockReturnValue(new Promise(() => {}));
      mockCreateRoom.mockReturnValue(new Promise(() => {}));
      render(<Home />);
      await _wait(0);
      if (kind === 'with bots') {
        fireEvent.click(_hero().getByRole('button', { name: 'Play with bots' }));
      } else {
        fireEvent.click(screen.getByRole('button', { name: /Play now!/ }));
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Room' }));
      }
      await _returnToTab();
      await _wait(120_000);
      await _returnToTab();
      expect(kind === 'with bots' ? mockCreatePrivateLobby : mockCreateRoom).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    });
  });

  it('can retry a failed lookup and rejects a cancelled switch from a guest lobby', async () => {
    mockGetReturningRoom.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ room: { code: 'ABC123', destination: 'lobby' }, hosting: false });
    render(<Home />);
    fireEvent.click(await screen.findByRole('button', { name: /Retry/ }));
    expect(await screen.findByRole('button', { name: /Return to lobby/ })).toBeVisible();
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    _submitJoin('DEF456');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});

describe('Home before the first room', () => {
  const originalFetch = global.fetch;
  const requireReady = jest.fn();
  let safety: jest.SpyInstance;

  beforeEach(() => {
    localStorage.clear();
    jest.clearAllMocks();
    global.fetch = jest.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    mockGetReturningRoom.mockResolvedValue({ room: null, hosting: false });
    mockCreatePrivateLobby.mockResolvedValue({ code: 'ABC123' });
    requireReady.mockReset();
    safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({
      ...Safety.NO_SAFETY_STEPS, needs: 'rules', ageGroup: null, ready: false, requireReady,
    });
  });
  afterEach(() => {
    safety.mockRestore();
    global.fetch = originalFetch;
    localStorage.clear();
  });

  async function _press(name: string) {
    await act(async () => { fireEvent.click(_hero().getByRole('button', { name })); });
  }

  it('asks first and starts the game with bots after the answer', async () => {
    let answer!: (ready: boolean) => void;
    requireReady.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    mockSetGuestName.mockReturnValueOnce({ displayName: 'Guest', sessionId: 'guest-1', placeholder: true });
    render(<Home />);
    await _press('Play with bots');
    expect(mockCreatePrivateLobby).not.toHaveBeenCalled();
    saveSafetyAnswer('adult');
    await act(async () => answer(true));
    expect(mockSetGuestName).toHaveBeenCalledWith('Guest', true);
    expect(mockCreatePrivateLobby).toHaveBeenCalledWith(6, 'Guest', expect.objectContaining({ startWithBots: true }));
    expect(mockPush).toHaveBeenCalledWith('/room/ABC123');
  });

  it('starts one game with bots however often it is pressed during the check', async () => {
    let answer!: (ready: boolean) => void;
    requireReady.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    mockSetGuestName.mockReturnValue({ displayName: 'Guest', sessionId: 'guest-1', placeholder: true });
    render(<Home />);
    const button = _hero().getByRole('button', { name: 'Play with bots' });
    await act(async () => { fireEvent.click(button); });
    expect(button).toBeDisabled();
    await act(async () => { fireEvent.click(button); });
    await act(async () => answer(true));
    expect(requireReady).toHaveBeenCalledTimes(1);
    expect(mockCreatePrivateLobby).toHaveBeenCalledTimes(1);
  });

  it.each([null, { displayName: 'Typed', sessionId: 'guest-1' }])('gives a teenager a suggested name for a game with bots (guest %j)', async guest => {
    mockGuest = guest;
    requireReady.mockImplementationOnce(async () => { saveSafetyAnswer('13_to_17'); return true; });
    mockSetGuestName.mockReturnValueOnce({ displayName: 'Quiet Otter 41', sessionId: 'guest-1', placeholder: true, appMade: true });
    render(<Home />);
    await act(async () => {});
    await _press('Play with bots');
    expect(mockSetGuestName).toHaveBeenCalledWith('Quiet Otter 41', true, true);
    expect(mockCreatePrivateLobby).toHaveBeenCalledWith(6, 'Quiet Otter 41', expect.objectContaining({ recoveryKey: 'guest-1' }));
  });

  it('starts nothing when the player closes the form', async () => {
    requireReady.mockResolvedValue(false);
    render(<Home />);
    await _press('Play with bots');
    await _press('Play now!');
    _submitJoin('DEF456');
    await act(async () => {});
    expect(requireReady).toHaveBeenCalledTimes(3);
    expect(mockCreatePrivateLobby).not.toHaveBeenCalled();
    expect(mockSetGuestName).not.toHaveBeenCalled();
    expect(mockEnsureGuestName).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(_hero().getByRole('button', { name: 'Play with bots' })).toBeEnabled();
  });

  it('gives the focus back to Play with bots when the player closes the form', async () => {
    const form = document.body.appendChild(document.createElement('input'));
    let close!: () => void;
    requireReady.mockReturnValueOnce(new Promise(resolve => { close = () => resolve(false); }));
    render(<Home />);
    const button = _hero().getByRole('button', { name: 'Play with bots' });
    button.focus();
    await _press('Play with bots');
    form.focus();
    // The form closes while the button is still off, so the focus has nowhere to go.
    form.remove();
    button.focus();
    expect(button).not.toHaveFocus();
    await act(async () => close());
    expect(button).toBeEnabled();
    expect(button).toHaveFocus();
  });

  it('links everyone to Safety from the profile menu', async () => {
    render(<Home />);
    fireEvent.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.getByRole('link', { name: 'Safety' })).toHaveAttribute('href', '/safety');
  });

  it('goes back into a running game without asking', async () => {
    mockGuest = { displayName: 'Mira', sessionId: 'guest-1' };
    mockGetReturningRoom.mockResolvedValue({ room: { code: 'ABC123', destination: 'game' }, hosting: false });
    render(<Home />);
    fireEvent.click(await screen.findByRole('button', { name: /Return to game/ }));
    expect(mockPush).toHaveBeenLastCalledWith('/game/ABC123');
    mockPush.mockClear();
    _submitJoin('ABC123');
    await act(async () => {});
    expect(mockPush).toHaveBeenCalledWith('/game/ABC123');
    expect(requireReady).not.toHaveBeenCalled();
  });

  it('opens the name step for a rename and keeps the guest', async () => {
    mockGuest = { displayName: 'Mira', sessionId: 'guest-1' };
    mockGetReturningRoom.mockResolvedValue({ room: { code: 'ABC123', destination: 'lobby' }, hosting: false });
    const confirm = jest.spyOn(window, 'confirm');
    render(<Home />);
    await screen.findByRole('button', { name: /Return to lobby/ });
    const nav = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    fireEvent.click(nav.getByRole('button', { name: 'Profile' }));
    fireEvent.click(nav.getByRole('button', { name: 'Change display name' }));
    expect(mockOpenNameStep).toHaveBeenCalledTimes(1);
    expect(mockClearGuest).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});

function _submitJoin(input: string) {
  const field = screen.getByRole('textbox', { name: /Join by code/i });
  fireEvent.change(field, { target: { value: input } });
  fireEvent.click(screen.getByRole('button', { name: 'Join room' }));
  return field;
}

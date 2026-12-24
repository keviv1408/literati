import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountProvider, useAccount } from '@/contexts/AccountContext';
import * as Account from '@/contexts/AccountContext';
import * as Safety from '@/contexts/SafetyContext';
import AccountPreferences from '@/components/AccountPreferences';
import PlayerSettingsPage from '@/app/settings/page';
import TranslationProvider from '@/components/TranslationProvider';
import VoiceBalance from '@/components/VoiceBalance';
import { getVoiceBalance } from '@/lib/api';
import { isMuted, setMuted } from '@/lib/audio';
import { i18n, selectLanguage } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import { saveAccountName } from '@/lib/safetyApi';
import { signInCallbackUrl } from '@/lib/signInReturn';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  usePathname: () => window.location.pathname,
}));

jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  getVoiceBalance: jest.fn().mockResolvedValue({ remainingSeconds: 3360, totalSeconds: 3600 }),
}));

jest.mock('@/lib/safetyApi', () => ({
  ...jest.requireActual('@/lib/safetyApi'),
  saveAccountName: jest.fn(),
  getSuggestedNames: jest.fn().mockResolvedValue(['Quiet Otter 41']),
}));

jest.mock('@/lib/supabase/client', () => ({ getSupabaseBrowserClient: jest.fn() }));

function Settings() {
  useLanguage();
  const { displayName } = useAccount();
  return <><p>{displayName}</p><PlayerSettingsPage /></>;
}

it('requires sign-in before showing private settings to a direct visitor', () => {
  render(<PlayerSettingsPage />);
  expect(screen.getByRole('heading', { name: 'Player profile' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Voice time left this month' })).toBeNull();
  expect(screen.queryByText('Custom taunts')).toBeNull();
});

it('mutes a playing avatar immediately and keeps game sounds muted when the profile reopens', async () => {
  const save = jest.fn();
  const account = jest.spyOn(Account, 'useAccountProfile').mockReturnValue({
    profile: { display_name: 'Ada', avatar_id: 'avatar-1', default_language: 'en', nickname_suggestion: null },
    failed: false, retry: jest.fn(), save,
  });
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  setMuted(false);
  try {
    const first = render(<AccountPreferences />);
    fireEvent.click(screen.getByText('Collection'));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Frog' }));
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('slider', { name: 'Game volume' }), { target: { value: '0' } });
    expect(pause.mock.contexts).toContain(play.mock.contexts[0]);
    expect(isMuted()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview Penguin' }));
    expect(play).toHaveBeenCalledTimes(1);
    first.unmount();

    render(<AccountPreferences />);
    const volume = screen.getByRole('slider', { name: 'Game volume' });
    expect(volume).toHaveValue('0');
    fireEvent.change(volume, { target: { value: '50' } });
    expect(isMuted()).toBe(false);
    fireEvent.click(screen.getByText('Collection'));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Penguin' }));
    expect(play).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
  } finally {
    setMuted(false);
    account.mockRestore();
    play.mockRestore();
    pause.mockRestore();
  }
});

it.each(['leave the lobby', 'reload the page'])('defers the broadcast account in the guest lobby until you %s', action => {
  let notify!: (event: AuthChangeEvent, session: Session | null) => void;
  const account = { access_token: 'member-token', user: { id: 'member' } } as Session;
  let currentSession: Session | null = null;
  const select = jest.fn();
  (getSupabaseBrowserClient as jest.Mock).mockReturnValue({
    auth: { onAuthStateChange: (callback: typeof notify) => {
      notify = callback;
      callback('INITIAL_SESSION', currentSession);
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    } },
    from: select,
  });
  function Identity() {
    const { session } = useAccount();
    return <span>{session?.user.id || 'guest'}</span>;
  }
  const view = () => <AccountProvider><Identity /></AccountProvider>;
  window.history.pushState(null, '', '/room/ABC123');
  const app = render(view());
  signInCallbackUrl();
  currentSession = account;
  act(() => notify('SIGNED_IN', account));
  expect(screen.getByText('guest')).toBeVisible();
  expect(select).not.toHaveBeenCalled();

  if (action === 'reload the page') {
    app.unmount();
    render(view());
  } else {
    window.history.pushState(null, '', '/');
    app.rerender(view());
    expect(screen.getByText('member')).toBeVisible();
    window.history.pushState(null, '', '/room/ABC123');
    app.rerender(view());
  }
  expect(screen.getByText('member')).toBeVisible();
  window.history.replaceState(null, '', '/');
});

it('keeps the guest at a game table after signing in, also after a reload, until they leave it', () => {
  let notify!: (event: AuthChangeEvent, session: Session | null) => void;
  const account = { access_token: 'member-token', user: { id: 'member' } } as Session;
  let currentSession: Session | null = null;
  (getSupabaseBrowserClient as jest.Mock).mockReturnValue({
    auth: { onAuthStateChange: (callback: typeof notify) => {
      notify = callback;
      callback('INITIAL_SESSION', currentSession);
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    } },
    from: jest.fn(),
  });
  function Identity() {
    const { session, keepsGuestSeat } = useAccount();
    return <span>{session?.user.id || (keepsGuestSeat ? 'signed in, playing as guest' : 'guest')}</span>;
  }
  const view = () => <AccountProvider><Identity /></AccountProvider>;
  window.history.pushState(null, '', '/game/ABC123');
  const app = render(view());
  signInCallbackUrl();
  expect(screen.getByText('guest')).toBeVisible();
  currentSession = account;
  act(() => notify('SIGNED_IN', account));
  expect(screen.getByText('signed in, playing as guest')).toBeVisible();

  app.unmount();
  const reloaded = render(view());
  expect(screen.getByText('signed in, playing as guest')).toBeVisible();
  window.history.pushState(null, '', '/');
  reloaded.rerender(view());
  expect(screen.getByText('member')).toBeVisible();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

it.each(['Original', '   '])('saves the signed-in profile from nickname %j and restores its defaults with a different device language', async initialName => {
  const row = { display_name: initialName, avatar_id: 'avatar-1', default_language: null };
  let failSave = true;
  jest.mocked(saveAccountName).mockImplementation(async (token, displayName) => {
    expect(token).toBe('member-token');
    if (failSave) throw new Error('offline');
    row.display_name = displayName;
    return { displayName };
  });
  const select = jest.fn(() => query);
  const update = jest.fn(changes => ({
    eq: (field: string, id: string) => {
      expect([field, id]).toEqual(['id', 'member']);
      return { select: () => ({ single: async () => {
        if (failSave) return { error: new Error('offline') };
        Object.assign(row, changes);
        return { data: { ...row } };
      } }) };
    },
  }));
  const query = {
    eq: () => query,
    abortSignal: () => query,
    single: async () => ({ data: { ...row } }),
  };
  const client = {
    from: (table: string) => {
      expect(table).toBe('user_profiles');
      return { select, update };
    },
    auth: { onAuthStateChange: (callback: (event: AuthChangeEvent, session: Session) => void) => {
      callback('SIGNED_IN', { access_token: 'member-token', user: { id: 'member', user_metadata: { full_name: 'Google name' } } } as Session);
      return { data: { subscription: { unsubscribe: jest.fn() } } };
    } },
  };
  (getSupabaseBrowserClient as jest.Mock).mockReturnValue(client);
  const first = render(<AccountProvider><TranslationProvider><Settings /></TranslationProvider></AccountProvider>);
  const name = await screen.findByRole('textbox', { name: 'Display Name' });
  expect(name).toHaveValue(initialName);
  expect(screen.getByText(initialName.trim() || 'Player')).toBeVisible();
  const meter = await screen.findByRole('meter', { name: 'Voice time left this month' });
  expect(meter).toHaveAttribute('aria-valuetext', '56 min of 60 min left this month');
  expect(screen.getByText('56 min')).toBeVisible();
  expect(screen.queryByText('56 min of 60 min left this month')).toBeNull();
  fireEvent.change(name, { target: { value: '  Ada  ' } });
  expect(screen.getByText('Collection')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'fr' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save');
  expect(i18n.resolvedLanguage).toBe('en');
  failSave = false;
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(i18n.resolvedLanguage).toBe('fr'));
  expect(screen.getByText('Ada')).toBeVisible();
  expect(row).toEqual({ display_name: 'Ada', avatar_id: 'avatar-1', default_language: 'fr' });
  first.unmount();
  selectLanguage('ja');
  const fresh = render(<AccountProvider><TranslationProvider><Settings /></TranslationProvider></AccountProvider>);
  expect(await screen.findByDisplayValue('Ada')).toBeVisible();
  await waitFor(() => expect(i18n.resolvedLanguage).toBe('fr'));
  expect(screen.getByRole('combobox')).toHaveValue('fr');
  expect(update.mock.calls).toEqual([[{ default_language: 'fr' }]]);
  fresh.unmount();
  expect(i18n.resolvedLanguage).toBe('ja');
  selectLanguage('en');
});

it.each<[number, number, string]>([
  [3600, 100, 'text-emerald-400'],
  [1818, 50.5, 'text-emerald-400'],
  [1800, 50, 'text-orange-400'],
  [738, 20.5, 'text-orange-400'],
  [720, 20, 'text-red-400'],
  [0, 0, 'text-red-400'],
])('shows %i remaining seconds as a proportional voice meter', async (remaining, percent, color) => {
  jest.mocked(getVoiceBalance).mockResolvedValueOnce({ remainingSeconds: remaining, totalSeconds: 3600 });
  render(<VoiceBalance token="member-token" />);
  const meter = await screen.findByRole('meter');
  expect(meter).toHaveAttribute('aria-valuenow', String(remaining));
  expect(meter).toHaveAttribute('aria-valuemax', '3600');
  expect(meter.firstElementChild).toHaveStyle({ width: `${percent}%` });
  expect(meter.parentElement).toHaveClass(color);
});

it('can retry a timed-out balance request with a fresh signal', async () => {
  jest.useFakeTimers();
  try {
    const getBalance = jest.mocked(getVoiceBalance);
    getBalance.mockClear().mockImplementationOnce((_token, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
    }));
    const view = render(<VoiceBalance token="member-token" />);
    const first = getBalance.mock.calls[0][1];
    await act(() => jest.advanceTimersByTimeAsync(8000));
    expect(first?.aborted).toBe(true);
    expect(screen.getByText('Voice balance is temporarily unavailable.')).toBeVisible();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(getBalance).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTimeAsync(52000));
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '3360');
    const next = getBalance.mock.calls[1][1];
    expect(next).not.toBe(first);
    expect(next?.aborted).toBe(false);
    view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

describe('the settings of an account that is not known to be an adult’s', () => {
  const profile = { display_name: 'Calm Heron 77', avatar_id: 'avatar-1', default_language: 'en' as const, nickname_suggestion: null };
  const save = jest.fn();
  let account: jest.SpyInstance;
  let safety: jest.SpyInstance;
  const requireReady = jest.fn();
  const refresh = jest.fn();
  function _as(state: Partial<Safety.SafetyValue>) {
    safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, requireReady, refresh, ...state });
  }
  beforeEach(() => {
    save.mockReset();
    requireReady.mockReset();
    refresh.mockReset();
    account = jest.spyOn(Account, 'useAccountProfile').mockReturnValue({ profile, failed: false, retry: jest.fn(), save });
  });
  afterEach(() => { account.mockRestore(); safety.mockRestore(); });

  it('lets a teenager pick another name, with no text field and no custom taunts', async () => {
    requireReady.mockResolvedValue(true);
    _as({ ageGroup: '13_to_17' });
    render(<AccountPreferences />);
    expect(screen.getByText('Calm Heron 77')).toBeVisible();
    expect(screen.queryByText('Custom taunts')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change display name' }));
    expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use this name' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({ display_name: 'Quiet Otter 41' });
  });

  it('saves only the language after a teenager picked another name', async () => {
    _as({ ageGroup: '13_to_17' });
    const app = render(<AccountPreferences />);
    account.mockReturnValue({ profile: { ...profile, display_name: 'Quiet Otter 41' }, failed: false, retry: jest.fn(), save });
    app.rerender(<AccountPreferences />);
    expect(screen.getByText('Quiet Otter 41')).toBeVisible();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'fr' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({ default_language: 'fr' });
  });

  it('says why the name cannot be changed when the account could not be checked', async () => {
    requireReady.mockResolvedValue(true);
    _as({ ageGroup: null, ready: false });
    render(<AccountPreferences />);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change display name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check your account. Try again.");
    expect(screen.getByRole('button', { name: 'Change display name' })).toBeVisible();
  });

  it('asks for age and rules before the custom lines open', async () => {
    _as({ ageGroup: null, needs: 'rules', ready: false });
    render(<AccountPreferences />);
    expect(screen.queryByRole('textbox')).toBeNull();
    const lines = screen.getByText('Custom taunts').closest('details')!;
    requireReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    lines.open = true;
    await waitFor(() => expect(lines.open).toBe(false));
    expect(requireReady).toHaveBeenCalledTimes(1);
    lines.open = true;
    await waitFor(() => expect(requireReady).toHaveBeenCalledTimes(2));
    expect(lines.open).toBe(true);
  });
});

describe('voice on the settings page', () => {
  let account: jest.SpyInstance;
  let safety: jest.SpyInstance;
  const _open = (session: Session | null, ageGroup: Safety.SafetyValue['ageGroup']) => {
    account = jest.spyOn(Account, 'useAccount').mockReturnValue({ session, loading: false, displayName: 'Ada' } as ReturnType<typeof Account.useAccount>);
    safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, ageGroup });
    render(<PlayerSettingsPage />);
  };
  const member = { access_token: 'member-token', user: { id: 'member' } } as Session;
  afterEach(() => {
    account.mockRestore();
    safety.mockRestore();
    window.history.replaceState({}, '', '/');
  });

  it.each(['13_to_17', null] as const)('shows no voice time for %s', async group => {
    jest.mocked(getVoiceBalance).mockClear();
    _open(member, group);
    expect(document.body).not.toHaveTextContent(/voice/i);
    expect(getVoiceBalance).not.toHaveBeenCalled();
  });

  it.each([['13_to_17', false], [null, false], ['adult', true]] as const)('offers voice to a visitor from a room when the answer is %s: %s', (group, offers) => {
    window.history.replaceState({}, '', '/settings?room=ABC123');
    _open(null, group);
    expect(!!screen.queryByText(/play with voice/)).toBe(offers);
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled();
  });
});

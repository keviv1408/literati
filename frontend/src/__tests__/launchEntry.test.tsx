import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AccountControls from '@/components/AccountControls';
import { SignInNoticeVisit } from '@/components/InAppSignInNotice';
import { trackEvent } from '@/lib/analytics';
import { clearGoogleCredential, signInWithGoogle } from '@/lib/androidGoogleAuth';
import { isInAppBrowser } from '@/lib/inAppBrowser';
import { pastedEmailLink } from '@/lib/signInReturn';
import { supabaseUrl } from '@/lib/supabase/config';
import { supportMail } from '@/lib/supportMail';

const mockSignIn = jest.fn();
const mockSignOut = jest.fn();
const mockSendLink = jest.fn();
const mockVerifyOtp = jest.fn();
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({ auth: { signInWithOAuth: mockSignIn, signOut: mockSignOut, signInWithOtp: mockSendLink, verifyOtp: mockVerifyOtp } }),
}));
const mockAccount: { session: object | null; loading: boolean; keepsGuestSeat?: boolean } = { session: null, loading: false };
jest.mock('@/contexts/AccountContext', () => ({ useAccount: () => mockAccount }));
jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));
jest.mock('@/lib/androidGoogleAuth', () => ({ clearGoogleCredential: jest.fn(), signInWithGoogle: jest.fn() }));

const ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36';
const instagram = ios + ' Instagram 332.0.0.26.90';
const safari = ios + ' Version/17.5 Mobile/15E148 Safari/604.1';

afterEach(() => {
  mockAccount.session = null;
  mockAccount.loading = false;
  mockAccount.keepsGuestSeat = false;
  window.sessionStorage.clear();
  jest.restoreAllMocks();
  jest.clearAllMocks();
  delete process.env.NEXT_PUBLIC_BUILD_TARGET;
  window.history.replaceState({}, '', '/');
});

it.each([
  instagram, android + ' Instagram 332.0.0.26.90', ios + ' [FBAN/FBIOS;FBAV/475.0]',
  android + ' [FB_IAB/FB4A;FBAV/475.0]', ios + ' [FBAN/MessengerForiOS;FBAV/460.0]',
  ios + ' BytedanceWebview/d8a21c JsSdk/2.0 musical_ly_35.1.0', ios + ' Snapchat/13.2',
  ios + ' Mobile/15E148 Line/14.11.2', android + ' LinkedInApp/4.1',
  'Mozilla/5.0 (Linux; Android 12; Pixel 4 Build/SP1A; wv) AppleWebKit/537.36 Version/4.0 Chrome/120.0.0.0',
])('recognizes the embedded browser in %s', ua => expect(isInAppBrowser(ua)).toBe(true));

it('keeps standalone Safari, Chrome and the Android build on their usual path', () => {
  expect(isInAppBrowser(safari)).toBe(false);
  expect(isInAppBrowser(android)).toBe(false);
  process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
  expect(isInAppBrowser(instagram)).toBe(false);
});

it('counts a visible notice once and copies the current link without starting OAuth', async () => {
  const user = userEvent.setup();
  jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(instagram);
  window.history.replaceState({}, '', '/room/ABC123?utm_source=friend');
  const view = render(<AccountControls visible={false} />, { reactStrictMode: true, wrapper: SignInNoticeVisit });
  expect(trackEvent).not.toHaveBeenCalled();
  view.rerender(<AccountControls visible />);
  await user.click(screen.getByRole('button', { name: 'Copy current link' }));
  expect(await navigator.clipboard.readText()).toBe(window.location.href);
  expect(screen.getByRole('button', { name: 'Link copied' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /Google/ })).toBeNull();
  expect(mockSignIn).not.toHaveBeenCalled();
  view.rerender(<><AccountControls visible /><AccountControls visible /></>);
  expect(jest.mocked(trackEvent).mock.calls).toEqual([['signin_in_app_notice_shown']]);
  view.unmount();
  render(<AccountControls visible />, { wrapper: SignInNoticeVisit });
  expect(jest.mocked(trackEvent).mock.calls).toEqual([['signin_in_app_notice_shown'], ['signin_in_app_notice_shown']]);
});

it('offers the selected link when clipboard access is denied', async () => {
  const user = userEvent.setup();
  jest.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Denied'));
  jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(instagram);
  render(<AccountControls />);
  await user.click(screen.getByRole('button', { name: 'Copy current link' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Select and copy this link' });
  expect(input.value).toBe(window.location.href);
  expect(input.selectionEnd).toBe(input.value.length);
});

it('starts Google OAuth in Safari and distinguishes both failure stages', async () => {
  jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(safari);
  mockSignIn.mockResolvedValue({ error: new Error('private provider error') });
  window.history.replaceState({}, '', '/?signin=failed&utm_source=friend');
  render(<AccountControls showLegalNote />, { reactStrictMode: true });
  expect(window.location.search).toBe('?utm_source=friend');
  expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms.html');
  expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy.html');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(await screen.findByText(/Couldn’t start Google sign-in/)).toBeVisible();
  expect(mockSignIn).toHaveBeenCalledWith({
    provider: 'google', options: { redirectTo: window.location.origin + '/auth/callback' },
  });
  expect(jest.mocked(trackEvent).mock.calls).toEqual([
    ['signin_failed', { stage: 'callback' }], ['signin_started'], ['signin_failed', { stage: 'start' }],
  ]);
});

it('uses the native Google picker on Android and opens the exported stats page', async () => {
  const user = userEvent.setup();
  process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
  mockSignOut.mockResolvedValue({ error: null });
  const view = render(<AccountControls />);

  expect(screen.queryByRole('button', { name: 'Sign in with email' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(signInWithGoogle).toHaveBeenCalledTimes(1);
  expect(mockSignIn).not.toHaveBeenCalled();

  mockAccount.session = {};
  view.rerender(<AccountControls />);
  expect(screen.getByRole('link', { name: 'My stats' })).toHaveAttribute('href', '/stats.html');
  await user.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
  expect(clearGoogleCredential).toHaveBeenCalledTimes(1);
});

it('requests a signup link and lets the player retry after a delivery failure', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/settings?room=abc123');
  mockSendLink.mockResolvedValueOnce({ error: new Error('delivery unavailable') }).mockResolvedValueOnce({ error: null });
  render(<AccountControls />);
  await user.click(screen.getByRole('button', { name: 'Sign in with email' }));
  await user.type(screen.getByLabelText('Email address'), 'player@example.test');
  await user.click(screen.getByRole('button', { name: 'Send sign-in link' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send the link');
  await user.click(screen.getByRole('button', { name: 'Send sign-in link' }));
  expect(mockSendLink).toHaveBeenLastCalledWith({
    email: 'player@example.test', options: { emailRedirectTo: window.location.origin + '/auth/callback', shouldCreateUser: true },
  });
  expect(await screen.findByRole('status')).toHaveTextContent('player@example.test');
  expect(document.cookie).toContain('literati_signin_room=ABC123');
});

it('lets the original tab retry a used email code or request another email', async () => {
  const user = userEvent.setup();
  mockSendLink.mockResolvedValue({ error: null });
  mockVerifyOtp.mockResolvedValue({ data: { session: null }, error: { message: 'expired' } });
  render(<AccountControls />);
  await user.click(screen.getByRole('button', { name: 'Sign in with email' }));
  await user.type(screen.getByLabelText('Email address'), 'code@example.test');
  await user.click(screen.getByRole('button', { name: 'Send sign-in link' }));
  await user.type(screen.getByLabelText('Code or sign-in link'), '012345');
  await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }));
  expect(mockVerifyOtp).toHaveBeenCalledWith({ email: 'code@example.test', token: '012345', type: 'email' });
  expect(await screen.findByRole('alert')).toHaveTextContent(/request a new email/i);
  await user.click(screen.getByRole('button', { name: 'Try another email or resend' }));
  expect(screen.getByLabelText('Email address')).toHaveValue('code@example.test');
});

it('signs in beside the game, so the guest keeps the seat in this tab', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/game/ABC123');
  const tab = { opener: window, location: { replace: jest.fn() }, close: jest.fn() };
  const open = jest.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  mockSignIn.mockResolvedValue({ data: { url: 'https://accounts.example.test/' }, error: null });
  mockSendLink.mockResolvedValue({ error: null });
  mockVerifyOtp.mockResolvedValue({ data: { session: {} }, error: null });
  const view = render(<AccountControls signInOnly />);
  expect(screen.getByText(/keep your seat in this tab/i)).toBeVisible();

  await user.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(mockSignIn).toHaveBeenCalledWith({
    provider: 'google', options: { redirectTo: window.location.origin + '/auth/callback', skipBrowserRedirect: true },
  });
  expect(tab.location.replace).toHaveBeenCalledWith('https://accounts.example.test/');
  // An account has no seat at this table, so the new tab opens Home.
  expect(document.cookie).not.toContain('literati_signin_room=ABC123');

  const link = new URL('/auth/v1/verify?token=test&type=magiclink', supabaseUrl).href;
  await user.click(screen.getByRole('button', { name: 'Sign in with email' }));
  await user.type(screen.getByLabelText('Email address'), 'player@example.test');
  await user.click(screen.getByRole('button', { name: 'Send sign-in link' }));
  await user.type(screen.getByLabelText('Code or sign-in link'), link);
  await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }));
  expect(tab.location.replace).toHaveBeenLastCalledWith(expect.stringContaining('/auth/v1/verify?token=test'));
  open.mockReturnValueOnce(null);
  await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }));
  expect(screen.getByRole('alert')).toHaveTextContent('That code or link didn’t work.');

  const navigation = jest.spyOn(console, 'error').mockImplementation(() => {});
  await user.clear(screen.getByLabelText('Code or sign-in link'));
  await user.type(screen.getByLabelText('Code or sign-in link'), '123456');
  await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }));
  expect(mockVerifyOtp).toHaveBeenCalledTimes(1);
  // jsdom reports a page change as an error.
  expect(navigation).not.toHaveBeenCalled();

  mockAccount.keepsGuestSeat = true;
  view.rerender(<AccountControls signInOnly />);
  expect(screen.getByRole('status')).toHaveTextContent('Stay in this tab to keep playing.');
  expect(screen.queryByRole('button')).toBeNull();
});

it('accepts a copied email sign-in link and sets its return address to this browser', () => {
  const link = new URL('/auth/v1/verify?token=test&type=magiclink&redirect_to=https://example.test', supabaseUrl);
  const accepted = pastedEmailLink(link.href);
  expect(accepted?.searchParams.get('redirect_to')).toBe(window.location.origin + '/auth/callback');
  expect(accepted?.searchParams.get('token')).toBe('test');
  expect(pastedEmailLink('https://example.test' + link.pathname + link.search)).toBeUndefined();
  link.searchParams.set('type', 'recovery');
  expect(pastedEmailLink(link.href)).toBeUndefined();
});

it('shows legal links only at signed-out account entry after hydration', () => {
  mockAccount.loading = true;
  const view = render(<AccountControls showLegalNote />);
  const terms = () => screen.queryByRole('link', { name: 'Terms of Service' });
  expect(terms()).toBeNull();
  mockAccount.loading = false;
  mockAccount.session = {};
  view.rerender(<AccountControls showLegalNote />);
  expect(terms()).toBeNull();
  mockAccount.session = null;
  view.rerender(<AccountControls signInOnly />);
  expect(terms()).toBeNull();
  view.rerender(<AccountControls showLegalNote />);
  expect(terms()).toBeVisible();
});

it.each([
  ['/?utm_source=private', undefined, 'Literati problem', '/'],
  ['/room/ABC123?token=secret#anchor', 'ABC123', 'Literati problem (ABC123)', '/room/ABC123'],
])('builds a support draft for %s', (path, code, subject, pathname) => {
  const mail = new URL(supportMail(path!, code));
  expect(mail.protocol).toBe('mailto:');
  expect(mail.pathname).toBe('literati.support@gmail.com');
  expect(mail.searchParams.get('subject')).toBe(subject);
  expect(mail.searchParams.get('body')).toBe('What happened?\n\nPage: ' + pathname);
});

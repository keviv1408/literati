/** @jest-environment node */
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { SocialLogin } from '@capgo/capacitor-social-login';
import { signInWithGoogle, clearGoogleCredential } from '@/lib/androidGoogleAuth';

jest.mock('@capgo/capacitor-social-login', () => ({
  SocialLogin: { initialize: jest.fn(), login: jest.fn(), logout: jest.fn() },
}));

const login = jest.mocked(SocialLogin.login);
const fetchToken = jest.fn();
const { auth } = createClient('https://auth.example', 'public-test-key', {
  global: { fetch: fetchToken },
  auth: { autoRefreshToken: false, persistSession: false },
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'web-client-id' });
});
afterEach(() => jest.restoreAllMocks());

it('binds each native ID token to its sign-in attempt and establishes the Supabase session', async () => {
  const nonces = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    login.mockResolvedValueOnce({
      provider: 'google',
      result: {
        responseType: 'online', idToken: 'google-id', accessToken: null,
        profile: { id: 'test', email: null, familyName: null, givenName: null, name: null, imageUrl: null },
      },
    });
    fetchToken.mockResolvedValueOnce(Response.json({
      token_type: 'bearer', access_token: 'app-token', refresh_token: 'refresh', expires_in: 3600, user: { id: 'player' },
    }));
    await signInWithGoogle(auth);
    const [url, request] = fetchToken.mock.lastCall!;
    const body = JSON.parse(request.body);
    expect(url).toContain('grant_type=id_token');
    expect(body).toMatchObject({ provider: 'google', id_token: 'google-id' });
    expect(login).toHaveBeenLastCalledWith({
      provider: 'google', options: { style: 'standard', nonce: createHash('sha256').update(body.nonce).digest('hex') },
    });
    nonces.push(body.nonce);
  }
  expect(nonces[0]).not.toBe(nonces[1]);
  expect((await auth.getSession()).data.session?.user.id).toBe('player');
});

it('allows cancellation without exchanging a credential and surfaces other picker errors', async () => {
  login.mockRejectedValueOnce({ code: 'USER_CANCELLED' });
  await expect(signInWithGoogle(auth)).resolves.toBeUndefined();
  login.mockRejectedValueOnce(new Error('Sign-in failed'));
  await expect(signInWithGoogle(auth)).rejects.toThrow('Sign-in failed');
  expect(fetchToken).not.toHaveBeenCalled();
});

it('clears the native provider on sign-out, including after an app restart', async () => {
  await clearGoogleCredential();
  expect(SocialLogin.initialize).toHaveBeenCalledWith({
    google: { webClientId: 'web-client-id', mode: 'online', skipAuthOnlyAuthorizationAfterSignIn: true },
  });
  expect(SocialLogin.logout).toHaveBeenCalledWith({ provider: 'google' });
});

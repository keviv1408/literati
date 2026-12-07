import { SocialLogin } from '@capgo/capacitor-social-login';
import type { SupabaseClient } from '@supabase/supabase-js';

async function _initializeGoogle() {
  const webClientId = process.env.NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID;
  if (!webClientId) throw new Error('Missing Android Google sign-in client ID');
  await SocialLogin.initialize({
    google: { webClientId, mode: 'online', skipAuthOnlyAuthorizationAfterSignIn: true },
  });
}

export async function signInWithGoogle(auth: SupabaseClient['auth']) {
  await _initializeGoogle();
  const nonce = crypto.randomUUID();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce));
  const hashedNonce = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');

  let credential;
  try {
    credential = await SocialLogin.login({ provider: 'google', options: { nonce: hashedNonce, style: 'standard' } });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'USER_CANCELLED') return;
    throw error;
  }
  const { result } = credential;
  if (result.responseType !== 'online' || !result.idToken) throw new Error('Missing Google ID token');
  const { error } = await auth.signInWithIdToken({ provider: 'google', token: result.idToken, nonce });
  if (error) throw error;
}

export async function clearGoogleCredential() {
  await _initializeGoogle();
  await SocialLogin.logout({ provider: 'google' });
}

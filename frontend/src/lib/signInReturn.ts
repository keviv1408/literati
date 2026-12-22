import { supabaseUrl } from './supabase/config';

export const SIGN_IN_ROOM_COOKIE = 'literati_signin_room';
const GUEST_GAME_KEY = 'literati_guest_game';

let guestLobbyPath: string | null = null;

export function isLobbySignInSource(path: string | null) {
  return guestLobbyPath !== null && guestLobbyPath === path;
}

export function clearLobbySignInSource() {
  guestLobbyPath = null;
}

export function isGamePage() {
  return /^\/game\/[a-z0-9]{6}\/?$/i.test(window.location.pathname);
}

/** A game cannot move a seat to an account, so the tab that signs in stays a guest there, also after a reload. */
export function isGameSignInSource(path: string | null) {
  try {
    return path !== null && window.sessionStorage.getItem(GUEST_GAME_KEY) === path;
  } catch {
    return false;
  }
}

export function currentLobbyCode(): string | undefined {
  if (window.location.pathname === '/settings') {
    const room = new URLSearchParams(window.location.search).get('room');
    return room && /^[a-z0-9]{6}$/i.test(room) ? room.toUpperCase() : undefined;
  }
  return /^\/room\/([a-z0-9]{6})\/?$/i.exec(window.location.pathname)?.[1];
}

export function signInCallbackUrl(): string {
  const code = currentLobbyCode();
  if (code && window.location.pathname !== '/settings') guestLobbyPath = window.location.pathname;
  if (isGamePage()) window.sessionStorage.setItem(GUEST_GAME_KEY, window.location.pathname);
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  // Keep the allowlisted callback fixed even when the email opens in another tab.
  document.cookie = `${SIGN_IN_ROOM_COOKIE}=${code?.toUpperCase() ?? ''}; Path=/; Max-Age=${code ? 3600 : 0}; SameSite=Lax${secure}`;
  return new URL('/auth/callback', window.location.origin).href;
}

export function pastedEmailLink(value: string): URL | undefined {
  let link: URL;
  try {
    link = new URL(value);
  } catch {
    return;
  }
  const verification = new URL('/auth/v1/verify', supabaseUrl);
  const token = link.searchParams.get('token');
  const type = link.searchParams.get('type');
  if (link.origin !== verification.origin || link.pathname !== verification.pathname ||
      !token || (type !== 'magiclink' && type !== 'signup' && type !== 'email')) return;
  verification.searchParams.set('token', token);
  verification.searchParams.set('type', type);
  verification.searchParams.set('redirect_to', signInCallbackUrl());
  return verification;
}

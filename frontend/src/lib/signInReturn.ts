export const SIGN_IN_ROOM_COOKIE = 'literati_signin_room';

export function currentLobbyCode(): string | undefined {
  return /^\/room\/([a-z0-9]{6})\/?$/i.exec(window.location.pathname)?.[1];
}

export function signInCallbackUrl(): string {
  const code = currentLobbyCode();
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  // Keep the allowlisted callback fixed even when the email opens in another tab.
  document.cookie = `${SIGN_IN_ROOM_COOKIE}=${code?.toUpperCase() ?? ''}; Path=/; Max-Age=${code ? 3600 : 0}; SameSite=Lax${secure}`;
  return new URL('/auth/callback', window.location.origin).href;
}

const DEFAULT_PUBLIC_ORIGIN = 'https://literationline.com';
const ROOM_CODE = /^[A-Za-z0-9]{6}$/;
const PLAYER_INVITE_URL = /^https?:\/\/[^/?#@\\\s]+\/room\/([A-Za-z0-9]{6})\/?$/;

export function isRetiredRoomLink(query: Pick<URLSearchParams, 'has' | 'getAll'>): boolean {
  return query.has('spectate') || query.has('spectatorToken') || query.has('spectator_token')
    || query.getAll('role').includes('spectator');
}

export function markSharedInvite(path: string): string {
  return path + (path.includes('?') ? '&' : '?') + 'invite=1';
}

export function parseRoomJoinInput(input: string, webOrigin?: string): { code: string; shared: boolean } | null {
  const value = input.trim();
  if (ROOM_CODE.test(value)) return { code: value.toUpperCase(), shared: false };
  const shared = value.endsWith('?invite=1');
  // Check the pasted path before URL parsing can normalize it.
  const match = PLAYER_INVITE_URL.exec(shared ? value.slice(0, -'?invite=1'.length) : value);
  if (!match) return null;

  try {
    const { origin } = new URL(value);
    const publicOrigin = process.env.FRONTEND_URL || DEFAULT_PUBLIC_ORIGIN;
    return origin === publicOrigin || origin === webOrigin ? { code: match[1].toUpperCase(), shared } : null;
  } catch {
    return null;
  }
}

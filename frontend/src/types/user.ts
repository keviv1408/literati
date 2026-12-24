import { t } from '@/lib/i18n';

/**
 * Represents the user identity — either a Supabase-authenticated user
 * or an unauthenticated guest session.
 */

export interface GuestSession {
  type: 'guest';
  /** Ephemeral display name chosen by the user */
  displayName: string;
  /** Random ID generated client-side for this browser session */
  sessionId: string;
  /** Unix timestamp (ms) when the guest session was created */
  createdAt: number;
  /** True when the app picked the name, so the player is asked for one before friends see them. */
  placeholder?: boolean;
  /** True when the name came from the server's own list. */
  appMade?: boolean;
}

export interface AuthedUser {
  type: 'authed';
  id: string;
  displayName: string;
  email: string;
  avatarUrl?: string;
}

export type UserIdentity = GuestSession | AuthedUser;

// Validation constants
export const DISPLAY_NAME_MIN_LENGTH = 1;
export const DISPLAY_NAME_MAX_LENGTH = 20;
export const DISPLAY_NAME_PATTERN = /^(?:\p{L}\p{M}*(?:[\u200C\u200D](?=\p{L}))?|[\p{N}\p{Zs}_.'’-])+$/u;

export function validateDisplayName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length < DISPLAY_NAME_MIN_LENGTH) {
    return t('validation.emptyName');
  }
  if (trimmed.length > DISPLAY_NAME_MAX_LENGTH) {
    return t('validation.nameLength', { count: DISPLAY_NAME_MAX_LENGTH });
  }
  if (!DISPLAY_NAME_PATTERN.test(trimmed)) {
    return t('validation.nameCharacters');
  }
  return null;
}

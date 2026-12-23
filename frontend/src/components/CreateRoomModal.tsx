'use client';

/**
 * CreateRoomModal
 *
 * Overlay modal for configuring and creating a new private Literature game room.
 *
 * Presented when the host clicks "Private Room" on the home page (after their
 * display name has already been set via GuestNameModal).
 *
 * Form: player count, 6 or 8 (radio cards). Rooms always remove the 7s.
 *
 * The created room data is cached in sessionStorage so the room lobby page can
 * display instantly without an additional API round-trip.
 */

import type { BotDifficulty } from '@/types/game';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { playerError } from '@/lib/playerError';
import { t } from '@/lib/i18n';
import CardFan from '@/components/CardFan';
import React, {
  FormEvent,
  KeyboardEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { createRoom, ApiError, type ReturningRoom } from '@/lib/api';
import { roomPath } from '@/lib/appPaths';
import { trackEvent } from '@/lib/analytics';
import { useAccount } from '@/contexts/AccountContext';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety } from '@/contexts/SafetyContext';
import {
  PLAYER_COUNT_OPTIONS,
  type Room,
  type RoomStatus,
} from '@/types/room';

// ── Session-storage helpers ───────────────────────────────────────────────────

/** Cache key for the newly created room so the lobby page can skip its fetch. */
export function getCreatedRoomCacheKey(code: string): string {
  return `literati_created_room_${code.toUpperCase()}`;
}

/** Persist a freshly created room to sessionStorage (tab-scoped). */
export function cacheCreatedRoom(room: Room, startWithBots = false, botDifficulty?: BotDifficulty): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(getCreatedRoomCacheKey(room.code), JSON.stringify(startWithBots ? { ...room, startWithBots, botDifficulty } : room));
  } catch {
    // sessionStorage unavailable — non-fatal; lobby will fetch via API
  }
}

/** Read and clear the cached room (one-shot consumption). */
export function consumeCreatedRoom(code: string): (Room & { startWithBots?: boolean; botDifficulty?: BotDifficulty }) | null {
  if (typeof window === 'undefined') return null;
  const key = getCreatedRoomCacheKey(code);
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    sessionStorage.removeItem(key);
    return JSON.parse(raw) as Room;
  } catch {
    return null;
  }
}

export async function createPrivateLobby(playerCount: 6 | 8, displayName: string, { bearerToken, recoveryKey, startWithBots = false, botDifficulty }: {
  bearerToken?: string;
  recoveryKey: string | null;
  startWithBots?: boolean;
  botDifficulty?: BotDifficulty;
}) {
  const { room } = await createRoom({ playerCount, cardRemovalVariant: 'remove_7s' }, displayName, bearerToken, recoveryKey);
  trackEvent('private_room_created', {
    player_count: room.player_count,
    card_removal_variant: room.card_removal_variant,
  });
  cacheCreatedRoom(room, startWithBots, botDifficulty);
  return room;
}

// ── Props ────────────────────────────────────────────────────────────────────

interface CreateRoomModalProps {
  /** Whether the modal is visible. */
  open: boolean;
  /** The guest's display name — used to obtain a backend bearer token. */
  displayName: string;
  /** Called when the modal should be hidden (cancel or post-success). */
  onClose: () => void;
  canCreate: boolean;
  confirmLeaveSeat: boolean;
  onHostConflict: (room: ReturningRoom | null) => void;
  children?: React.ReactNode;
}

// ── Component ────────────────────────────────────────────────────────────────

export default function CreateRoomModal({ open, ...props }: CreateRoomModalProps) {
  return open ? <CreateRoomForm {...props} /> : null;
}

function CreateRoomForm({
  displayName,
  onClose,
  canCreate,
  confirmLeaveSeat,
  onHostConflict,
  children,
}: Omit<CreateRoomModalProps, 'open'>) {
  const router = useRouter();
  const { session: account } = useAccount();
  const { guestSession } = useGuest();
  const { guard } = useSafety();

  // ── Form state ─────────────────────────────────────────────────────────────
  const [playerCount, setPlayerCount] = useState<6 | 8>(6);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useLocalizedMessage();

  // ── Focus management ───────────────────────────────────────────────────────
  const selectedRadioRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const modal = dialogRef.current!;
    const trigger = document.activeElement as HTMLElement | null;
    modal.showModal();
    selectedRadioRef.current?.focus();
    return () => { modal.close(); trigger?.focus({ preventScroll: true }); };
  }, []);

  useLayoutEffect(() => {
    // Removing a focused room action sends keyboard focus back to the document.
    if (document.activeElement === document.body) selectedRadioRef.current?.focus();
  }, [children]);

  // ── Keyboard handling ──────────────────────────────────────────────────────
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDialogElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!isSubmitting) onClose();
      }
    },
    [isSubmitting, onClose]
  );

  // ── Submit ─────────────────────────────────────────────────────────────────
  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (isSubmitting || !canCreate) return;
      if (confirmLeaveSeat && !window.confirm(t('home.createAnotherRoomAndLeaveYourCurrent'))) return;

      setError(null);
      setIsSubmitting(true);

      try {
        const room = await guard(() => createPrivateLobby(playerCount, displayName, {
          bearerToken: account?.access_token,
          recoveryKey: account ? null : guestSession?.sessionId ?? null,
        }));
        if (!room) {
          setIsSubmitting(false);
          return;
        }
        onClose();
        router.push(roomPath(room.code));
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 409) {
            const existing = (err.body as { existingRoom?: { code: string; status?: RoomStatus } })?.existingRoom;
            onHostConflict(existing?.code ? {
              code: existing.code,
              destination: existing.status === 'in_progress' ? 'game' : 'lobby',
            } : null);
          } else {
            setError(() => playerError(err));
          }
        } else {
          setError(() => t('rooms.couldNotReachTheServerPleaseTry'));
        }
        setIsSubmitting(false);
      }
    },
    [isSubmitting, canCreate, confirmLeaveSeat, onHostConflict, playerCount, displayName, guestSession, account, guard, onClose, router, setError]
  );

  return createPortal(
    /* Backdrop */
    <dialog
      ref={dialogRef}
      className="fixed inset-0 z-50 m-0 h-full max-h-none w-full max-w-none items-center justify-center bg-transparent px-4 py-4 backdrop:bg-transparent open:flex"
      // The explicit role keeps the body scroll lock in globals.css.
      role="dialog"
      aria-labelledby="create-room-title"
      onKeyDown={handleKeyDown}
      onCancel={(e) => { e.preventDefault(); if (!isSubmitting) onClose(); }}
    >
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={() => !isSubmitting && onClose()}
        aria-hidden="true"
      />

      {/* Card */}
      <div
        className="
          relative z-10 w-full max-w-sm
          overflow-y-auto max-h-[calc(100dvh-2rem)]
          bg-felt-panel
          border border-sage/40
          rounded-2xl shadow-2xl shadow-black/60
          p-6 sm:p-8
          animate-modal-in
        "
        onClick={(e) => e.stopPropagation()}
      >
        {/* Decorative suit symbols */}
        <div
          className="absolute top-3 left-4 text-sage/40 text-2xl select-none"
          aria-hidden="true"
        >
          ♣
        </div>
        <div
          className="absolute top-3 right-4 text-sage/40 text-2xl select-none"
          aria-hidden="true"
        >
          ♦
        </div>

        {/* Header */}
        <div className="text-center mb-6">
          <div className="text-4xl mb-3 select-none" aria-hidden="true">
            🔒
          </div>
          <h2
            id="create-room-title"
            className="text-2xl font-bold text-paper tracking-tight"
          >
            {t('rooms.createPrivateRoom')}
          </h2>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} noValidate>

          {/* ── Player count ──────────────────────────────────────────────── */}
          <fieldset className="mb-5">
            <legend className="block text-sm font-medium text-paper mb-2">
              {t('rooms.numberOfPlayers')}
            </legend>

            <div className="grid grid-cols-2 gap-3" role="radiogroup">
              {PLAYER_COUNT_OPTIONS.map((count) => {
                const isSelected = playerCount === count;
                return (
                  <label
                    key={count}
                    className={`
                      relative flex flex-col items-center justify-center
                      h-20 rounded-xl border-2 cursor-pointer
                      transition-all duration-150 select-none
                      focus-within:ring-2 focus-within:ring-sage focus-within:ring-offset-2 focus-within:ring-offset-felt-panel
                      ${
                        isSelected
                          ? 'border-sage bg-felt-hover text-paper'
                          : 'border-sage/40 bg-felt-inset text-paper-muted hover:border-sage hover:bg-felt-hover'
                      }
                    `}
                  >
                    <input
                      ref={isSelected ? selectedRadioRef : undefined}
                      type="radio"
                      name="playerCount"
                      value={count}
                      checked={isSelected}
                      onChange={() =>
                        setPlayerCount(count as 6 | 8)
                      }
                      className="sr-only"
                      aria-label={t('rooms.playerCount', { count })}
                    />

                    {/* Player icon row */}
                    <div
                      className="flex gap-0.5 mb-1.5"
                      aria-hidden="true"
                    >
                      {Array.from({ length: Math.min(count, 8) }).map(
                        (_, i) => (
                          <span
                            key={i}
                            className={`
                              w-2 h-2 rounded-full
                              ${isSelected ? 'bg-sage' : 'bg-sage/40'}
                            `}
                          />
                        )
                      )}
                    </div>

                    <span className="text-xl font-bold">{count}</span>
                    <span className="text-xs mt-0.5 opacity-70">
                      {t('rooms.teamSizes', { size: count / 2 })}
                    </span>

                    {/* Selected checkmark */}
                    {isSelected && (
                      <span
                        className="absolute top-1.5 right-2 text-sage text-xs"
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </fieldset>

          <fieldset disabled={isSubmitting} aria-live="polite" className="grid gap-2 empty:hidden mb-4 text-sm text-paper">
            {children}
          </fieldset>

          {/* ── Error message ─────────────────────────────────────────────── */}
          {error && (
            <p
              role="alert"
              className="mb-4 text-sm text-red-400 bg-red-900/20 border border-red-800/40 rounded-lg px-3 py-2"
            >
              {error}
            </p>
          )}

          {/* ── Actions ────────────────────────────────────────────────────── */}
          <div className="flex gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="
                flex-1 py-3 px-4 rounded-xl font-medium text-sm
                enabled:cursor-pointer border border-sage text-paper
                enabled:hover:bg-felt-hover
                disabled:opacity-40 disabled:cursor-not-allowed
                transition-all duration-150
                focus:outline-none focus:ring-2 focus:ring-sage focus:ring-offset-2 focus:ring-offset-felt-panel
              "
            >
              {t('rooms.cancel')}
            </button>

            <button
              type="submit"
              disabled={isSubmitting || !canCreate}
              className="
                flex-1 py-3 px-4 rounded-xl font-semibold text-sm
                enabled:cursor-pointer bg-copper enabled:hover:bg-copper-hover
                disabled:bg-felt-hover disabled:text-paper-muted/70 disabled:cursor-not-allowed
                text-felt shadow-lg shadow-black/20
                transition-all duration-150 active:scale-[0.98]
                focus:outline-none focus:ring-2 focus:ring-sage focus:ring-offset-2 focus:ring-offset-felt-panel
              "
            >
              {isSubmitting ? (
                <span className="flex items-center justify-center gap-2">
                  <CardFan compact />
                  {t('rooms.creating')}
                </span>
              ) : (
                t('rooms.createRoom')
              )}
            </button>
          </div>
        </form>
      </div>
    </dialog>,
    document.body
  );
}

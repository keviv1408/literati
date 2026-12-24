'use client';

/**
 * GuestNameModal
 *
 * A full-screen overlay modal that prompts unauthenticated users to enter a
 * display name before joining a game or lobby.
 *
 * Features:
 * - Non-empty validation
 * - Max-length enforcement (DISPLAY_NAME_MAX_LENGTH)
 * - Character-allowlist validation
 * - Character counter
 * - Accessible: focus trap, ARIA roles, keyboard submit (Enter)
 * - Mobile-friendly with large touch targets
 * - Animated entrance
 */

import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import CardFan from '@/components/CardFan';
import React, {
  FormEvent,
  KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety } from '@/contexts/SafetyContext';
import NamePicker from '@/components/safety/NamePicker';
import {
  DISPLAY_NAME_MAX_LENGTH,
  validateDisplayName,
} from '@/types/user';

export default function GuestNameModal() {
  useLanguage();
  const { isModalOpen: nameWanted, nameRefused, setGuestName, closeModal } = useGuest();
  const { ageGroup, requireReady } = useSafety();
  const isModalOpen = nameWanted && ageGroup !== null;
  const [name, setName] = useState('');
  const [showError, setShowError] = useState(false);
  const error = showError ? validateDisplayName(name) : null;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  // Age and rules come before the name, wherever the name was asked for.
  useEffect(() => {
    if (nameWanted && ageGroup === null) void requireReady().then(ready => { if (!ready) closeModal(); });
  }, [nameWanted, ageGroup, requireReady, closeModal]);

  useEffect(() => {
    const modal = dialogRef.current;
    if (!isModalOpen || !modal) return;
    const trigger = document.activeElement as HTMLElement | null;
    modal.showModal();
    return () => { modal.close(); trigger?.focus({ preventScroll: true }); };
  }, [isModalOpen]);

  // Auto-focus input when modal opens
  useEffect(() => {
    if (isModalOpen) {
      setName('');
      setShowError(false);
      // Small delay to let the animation complete
      const timer = setTimeout(() => inputRef.current?.focus(), 50);
      return () => clearTimeout(timer);
    }
  }, [isModalOpen]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDialogElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    },
    [closeModal]
  );

  const handleSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const validationError = validateDisplayName(name);
      if (validationError) {
        setShowError(true);
        inputRef.current?.focus();
        return;
      }
      setIsSubmitting(true);
      // setGuestName is synchronous, but use async pattern for future extension
      try {
        setGuestName(name.trim());
      } finally {
        setIsSubmitting(false);
      }
    },
    [name, setGuestName]
  );

  const handleNameChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      // Enforce max length at the input level
      if (value.length <= DISPLAY_NAME_MAX_LENGTH) {
        setName(value);
        // Clear error on change so user gets live feedback
        if (error) setShowError(false);
      }
    },
    [error]
  );

  if (!isModalOpen) return null;

  const remaining = DISPLAY_NAME_MAX_LENGTH - name.length;
  const isNearLimit = remaining <= 5;

  return (
    /* Backdrop */
    <dialog
      ref={dialogRef}
      className="fixed inset-0 z-50 m-0 h-full max-h-none w-full max-w-none items-center justify-center bg-transparent backdrop:bg-transparent open:flex"
      // The explicit role keeps the body scroll lock in globals.css.
      role="dialog"
      aria-labelledby="guest-modal-title"
      onKeyDown={handleKeyDown}
      onCancel={(e) => { e.preventDefault(); closeModal(); }}
    >
      {/* Semi-transparent overlay */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={closeModal}
        aria-hidden="true"
      />

      {/* Modal card */}
      <div
        className="
          relative z-10 w-full max-w-sm mx-4
          bg-felt-panel
          border border-sage/40
          rounded-2xl shadow-2xl shadow-black/60
          p-6 sm:p-8
          animate-modal-in
        "
        onClick={(e) => e.stopPropagation()}
      >
        {/* Card suit decorations */}
        <div
          className="absolute top-3 left-4 text-sage/40 text-2xl select-none"
          aria-hidden="true"
        >
          ♠
        </div>
        <div
          className="absolute top-3 right-4 text-sage/40 text-2xl select-none"
          aria-hidden="true"
        >
          ♥
        </div>

        {/* Header */}
        <div className="text-center mb-6">
          <div className="text-4xl mb-3 select-none" aria-hidden="true">
            🃏
          </div>
          <h2
            id="guest-modal-title"
            className="text-2xl font-bold text-paper tracking-tight"
          >
            {t('guest.welcomeToLiterati')}
          </h2>
          <p className="mt-1 text-sm text-paper-muted">
            {t('guest.chooseTheNameYourFriendsWillSee')}
          </p>
        </div>

        {nameRefused && <p role="alert" className="mb-4 text-center text-sm text-red-400">{t('safety.name.refused')}</p>}

        {/* Form */}
        {ageGroup === '13_to_17' ? <NamePicker onPick={picked => setGuestName(picked, false, true)} /> : <form onSubmit={handleSubmit} noValidate>
          <div className="mb-4">
            <label
              htmlFor="guest-display-name"
              className="block text-sm font-medium text-paper mb-1.5"
            >
              {t('guest.displayName')}
            </label>

            <div className="relative">
              <input
                ref={inputRef}
                id="guest-display-name"
                type="text"
                autoComplete="nickname"
                autoCapitalize="words"
                spellCheck={false}
                value={name}
                onChange={handleNameChange}
                placeholder={t('guest.eGCardshark99')}
                maxLength={DISPLAY_NAME_MAX_LENGTH}
                aria-describedby={
                  error ? 'guest-name-error' : 'guest-name-hint'
                }
                aria-invalid={!!error}
                className={`
                  w-full px-4 py-3 rounded-xl text-paper text-base
                  bg-felt-inset border
                  placeholder:text-paper-muted/70
                  focus:outline-none focus:ring-2 focus:ring-sage
                  transition-colors
                  ${
                    error
                      ? 'border-red-500 focus:ring-red-500'
                      : 'border-sage/50 hover:border-sage'
                  }
                `}
              />

              {/* Character counter */}
              <span
                aria-live="polite"
                className={`
                  absolute right-3 top-1/2 -translate-y-1/2 text-xs
                  ${isNearLimit ? 'text-amber-400' : 'text-paper-muted'}
                `}
              >
                {remaining}
              </span>
            </div>

            {/* Error message */}
            {error ? (
              <p
                id="guest-name-error"
                role="alert"
                className="mt-1.5 text-sm text-red-400"
              >
                {error}
              </p>
            ) : (
              <p
                id="guest-name-hint"
                className="mt-1.5 text-xs text-paper-muted"
              >
                {t('guest.lettersNumbersSpacesAndOnly')}
              </p>
            )}
          </div>

          {/* Submit button */}
          <button
            type="submit"
            disabled={isSubmitting || name.trim().length === 0}
            className="
              w-full py-3 px-4 rounded-xl font-semibold text-base
              enabled:cursor-pointer bg-copper enabled:hover:bg-copper-hover
              disabled:bg-felt-hover disabled:text-paper-muted/70 disabled:cursor-not-allowed
              text-felt
              transition-all duration-150
              focus:outline-none focus:ring-2 focus:ring-sage focus:ring-offset-2 focus:ring-offset-felt-panel
              active:scale-[0.98]
            "
          >
            {isSubmitting ? (
              <span className="flex items-center justify-center gap-2">
                <CardFan compact />
                {t('guest.joining')}
              </span>
            ) : (
              t('guest.continueAsGuest')
            )}
          </button>

        </form>}

        {/* Footer note */}
        <p className="mt-4 text-center text-xs text-paper-muted">
          {t('guest.guestStatsAreNotSaved')}
        </p>
      </div>
    </dialog>
  );
}

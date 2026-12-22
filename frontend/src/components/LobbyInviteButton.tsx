'use client';

import { trackEvent } from '@/lib/analytics';
import { t } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { isAndroidBuild } from '@/lib/appPaths';
import { markSharedInvite } from '@/lib/roomJoinInput';

export default function LobbyInviteButton({ roomCode, inviteLink }: { roomCode: string; inviteLink?: string }) {
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState('');
  const [showUnavailable, setShowUnavailable] = useState(false);
  const linkInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (manualLink) linkInput.current?.select();
  }, [manualLink]);

  async function _inviteFriends() {
    let url: string;
    if (isAndroidBuild()) {
      if (!inviteLink) {
        setShowUnavailable(true);
        return;
      }
      url = markSharedInvite(inviteLink);
      try {
        const { Capacitor } = await import('@capacitor/core');
        if (Capacitor.isNativePlatform()) {
          const { Share } = await import('@capacitor/share');
          if ((await Share.canShare()).value) {
            await Share.share({ title: t('lobby.playLiterati'), url });
            trackEvent('invite_shared', { method: 'share_sheet' });
            return;
          }
          return _copyInvite(url);
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'Share canceled') return;
        return _copyInvite(url);
      }
    } else {
      url = markSharedInvite(new URL(`/room/${roomCode}`, window.location.origin).href);
    }

    if (navigator.share) {
      try {
        await navigator.share({ title: t('lobby.playLiterati'), url });
        trackEvent('invite_shared', { method: 'share_sheet' });
        return;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
      }
    }

    await _copyInvite(url);
  }

  async function _copyInvite(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      trackEvent('invite_shared', { method: 'clipboard' });
      setManualLink('');
      setCopied(true);
    } catch {
      setManualLink(url);
      linkInput.current?.select();
    }
  }

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={_inviteFriends}
        className="group block w-full rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage"
      >
        <span className="button-face flex min-h-12 items-center justify-center gap-2 rounded-xl border border-sage bg-felt-panel px-3 py-2 text-sm font-semibold text-paper group-hover:bg-felt-hover">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 15V3m-4 4 4-4 4 4M6 11H4v10h16V11h-2" />
          </svg>
          <span aria-live="polite">{copied ? t('lobby.linkCopied') : t('lobby.inviteFriends')}</span>
        </span>
      </button>
      {showUnavailable && !inviteLink && (
        <p className="mt-2 text-xs text-paper-muted" role="status">
          {t('lobby.inviteLinkUnavailableReopenThisRoomAnd')}
        </p>
      )}
      {manualLink && (
        <label className="mt-2 block text-xs text-paper-muted">
          {t('lobby.copyThisInviteLink')}
          <input
            ref={linkInput}
            readOnly
            value={manualLink}
            onCopy={event => {
              const field = event.currentTarget;
              if (field.selectionStart === 0 && field.selectionEnd === manualLink.length) {
                trackEvent('invite_shared', { method: 'manual_copy' });
              }
            }}
            onFocus={(event) => event.currentTarget.select()}
            className="mt-1 w-full rounded border border-sage bg-felt-inset p-2 text-base text-paper"
          />
        </label>
      )}
    </div>
  );
}

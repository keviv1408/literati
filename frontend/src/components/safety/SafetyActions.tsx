'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { useSafety } from '@/contexts/SafetyContext';
import { t } from '@/lib/i18n';
import type { SafetyTarget } from '@/lib/safetyApi';

const _BUTTON = 'min-h-11 min-w-11 rounded-lg border px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-gold';
const _PLAIN = `${_BUTTON} border-sage/60 text-paper hover:bg-felt-hover`;

/** Block or Unblock, then Report, and Mute first where it makes sense. */
export function SafetyActions({ target, canMute = false, onUnblocked }: {
  target: SafetyTarget & { playerId: string }; canMute?: boolean; onUnblocked?: () => void;
}) {
  const { blocked, muted, block, unblock, toggleMute, openReport } = useSafety();
  const { playerId, name } = target;
  const isBlocked = blocked.has(playerId);
  const isMuted = muted.has(playerId);
  const group = useRef<HTMLDivElement>(null);
  const blockButton = useRef<HTMLButtonElement>(null);
  const [closed, setClosed] = useState(0);

  useLayoutEffect(() => {
    // The dialog gives the focus back to this button, where a second Enter would undo the block without a question.
    if (isBlocked && document.activeElement === blockButton.current) group.current?.focus({ preventScroll: true });
    // Another tab may have blocked the player while the question was open, so its end counts too.
  }, [isBlocked, blocked, closed]);

  async function _block() {
    await block(target);
    setClosed(count => count + 1);
  }

  async function _unblock() {
    if (await unblock(playerId)) onUnblocked?.();
  }

  return (
    <div ref={group} role="group" aria-label={name} tabIndex={-1}
      className="flex flex-wrap gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-gold">
      {canMute && !isBlocked && (
        <button type="button" className={_PLAIN} onClick={() => toggleMute(playerId)}
          aria-label={t(isMuted ? 'safety.mute.undoPlayer' : 'safety.mute.player', { name })}>
          {t(isMuted ? 'safety.mute.undo' : 'safety.mute.action')}
        </button>
      )}
      <button ref={blockButton} type="button" onClick={() => { if (isBlocked) void _unblock(); else void _block(); }}
        className={isBlocked ? _PLAIN : `${_BUTTON} border-copper/70 text-copper hover:bg-felt-hover`}
        aria-label={t(isBlocked ? 'safety.block.undoPlayer' : 'safety.block.player', { name })}>
        {t(isBlocked ? 'safety.block.undo' : 'safety.block.action')}
      </button>
      {/* The server only takes a report about someone from a shared room. */}
      {target.roomCode && <button type="button" className={_PLAIN} onClick={() => openReport(target)}
        aria-label={t('safety.report.player', { name })}>
        {t('safety.report.action')}
      </button>}
    </div>
  );
}

export function BlockedTag() {
  return <span className="shrink-0 rounded-full border border-copper/60 px-2 py-0.5 text-xs font-semibold text-copper">{t('safety.block.tag')}</span>;
}

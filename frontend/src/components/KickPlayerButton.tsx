'use client';

import Avatar from '@/components/Avatar';
import { t } from '@/lib/i18n';
import { useId, useRef } from 'react';

interface KickPlayerButtonProps {
  playerId: string;
  name: string;
  avatarId?: string | null;
  onKick: (playerId: string) => void;
}

/** Asks first: a kicked player cannot come back to the room. */
export default function KickPlayerButton({ playerId, name, avatarId, onKick }: KickPlayerButtonProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();

  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()}
        aria-label={t('lobby.kickPlayer', { name })} data-testid={`kick-btn-${playerId}`}
        className="
          ml-3 shrink-0 min-h-11 px-3 rounded-lg
          text-xs font-semibold
          bg-red-900/60 hover:bg-red-700/80
          text-red-300 hover:text-white
          border border-red-700/50 hover:border-red-500
          transition-all duration-150
          focus:outline-none focus:ring-2 focus:ring-red-500
          active:scale-95
        "
      >
        {t('lobby.kick')}
      </button>
      <dialog ref={dialog} role="alertdialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-help`}
        className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-sage/50 bg-felt-panel p-6 text-paper shadow-xl backdrop:bg-felt-inset/80">
        <div className="flex items-center gap-3">
          <span aria-hidden="true"><Avatar displayName={name} avatarId={avatarId} /></span>
          <h2 id={`${id}-title`} className="text-xl font-bold wrap-anywhere">{t('lobby.kickThisPlayer', { name })}</h2>
        </div>
        <p id={`${id}-help`} className="mt-2 text-sm">{t('lobby.kickedCannotReturn')}</p>
        {/* Cancel is on the right, where a second fast tap on the row's button would land. */}
        <div className="mt-5 flex flex-row-reverse flex-wrap gap-2">
          <button type="button" autoFocus onClick={() => dialog.current?.close()}
            className="min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover focus-visible:outline-2">{t('lobby.cancel')}</button>
          <button type="button" onClick={() => { dialog.current?.close(); onKick(playerId); }}
            className="min-h-11 rounded-lg bg-red-700 px-4 font-semibold text-white hover:bg-red-600 focus-visible:outline-2">{t('lobby.kick')}</button>
        </div>
      </dialog>
    </>
  );
}

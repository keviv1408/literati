'use client';

import { useId, useState } from 'react';
import { t } from '@/lib/i18n';
import ModalDialog from './ModalDialog';
import { SafetyActions } from './SafetyActions';

/** The "more" button at another person's lobby seat, left because the crown is on the right. Keep it next to the draggable card, not inside. */
export default function SeatMenu({ playerId, name, roomCode }: { playerId: string; name: string; roomCode?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={t('safety.players.more', { name })} onClick={() => setOpen(true)}
        className="absolute left-0 top-0 grid size-11 touch-manipulation place-items-center rounded-xl text-paper-muted hover:bg-felt-hover hover:text-paper focus-visible:outline-2 focus-visible:outline-gold">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-5">
          <circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" />
        </svg>
      </button>
      {open && (
        <ModalDialog labelledBy={id} onClose={() => setOpen(false)}>
          <div className="flex items-center justify-between gap-3">
            <h2 id={id} className="min-w-0 text-xl font-bold wrap-anywhere">{name}</h2>
            <button type="button" onClick={() => setOpen(false)}
              className="min-h-11 shrink-0 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover">{t('safety.close')}</button>
          </div>
          <SafetyActions target={{ playerId, name, ...(roomCode && { roomCode }) }} />
        </ModalDialog>
      )}
    </>
  );
}

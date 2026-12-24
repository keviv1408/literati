'use client';

import { useId } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import ModalDialog from './ModalDialog';

const _BUTTON = 'min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover focus-visible:outline-2';

/** Asks before a block. After a failed one it comes back with the reason. */
export function BlockDialog({ name, failed, onBlock, onClose }: {
  name: string; failed?: boolean; onBlock: () => void; onClose: () => void;
}) {
  useLanguage();
  const id = useId();
  return (
    <ModalDialog role="alertdialog" labelledBy={`${id}-title`} describedBy={`${id}-help`} onClose={onClose}>
      <h2 id={`${id}-title`} className="text-xl font-bold wrap-anywhere">{t('safety.block.title', { name })}</h2>
      <p id={`${id}-help`} className="text-sm leading-relaxed">{t('safety.block.help')}</p>
      {failed && <p role="alert" className="text-sm text-red-300 wrap-anywhere">{t('safety.block.failed', { name })}</p>}
      {/* Cancel is on the right, where a second fast tap on the row's button would land. */}
      <div className="flex flex-row-reverse flex-wrap gap-2">
        <button type="button" onClick={onClose} className={_BUTTON}>{t('lobby.cancel')}</button>
        <button type="button" onClick={onBlock}
          className="min-h-11 rounded-lg bg-red-700 px-4 font-semibold text-white hover:bg-red-600 focus-visible:outline-2">{t('safety.block.action')}</button>
      </div>
    </ModalDialog>
  );
}

export function UnblockFailedDialog({ onClose }: { onClose: () => void }) {
  useLanguage();
  const id = useId();
  return (
    <ModalDialog role="alertdialog" labelledBy={id} onClose={onClose}>
      <p id={id} className="font-semibold">{t('safety.block.undoFailed')}</p>
      <button type="button" onClick={onClose} className={`${_BUTTON} w-full`}>{t('safety.close')}</button>
    </ModalDialog>
  );
}

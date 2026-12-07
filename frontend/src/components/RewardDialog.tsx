'use client';

import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { t } from '@/lib/i18n';
import styles from './home/HomeRewards.module.css';

function _outsideDialog(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}

export default function RewardDialog({ title, onClose, returnFocus, dismissOnBackdrop = false, children }: {
  title: string; onClose: () => void; returnFocus?: RefObject<HTMLButtonElement | null>; dismissOnBackdrop?: boolean; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    const trigger = returnFocus?.current;
    return () => { modal.close(); trigger?.focus({ preventScroll: true }); };
  }, [returnFocus]);

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title}
    onPointerDown={event => { pressedBackdrop.current = dismissOnBackdrop && _outsideDialog(event); }}
    onClick={event => {
      if (dismissOnBackdrop && pressedBackdrop.current && _outsideDialog(event)) onClose();
      pressedBackdrop.current = false;
    }}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <button type="button" className={styles.close} aria-label={t('rewards.close')} onClick={onClose}>×</button>
    {children}
  </dialog>;
}

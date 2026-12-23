'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';

interface ModalDialogProps {
  role?: 'dialog' | 'alertdialog';
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  children: ReactNode;
}

/** Open for as long as it is on the page. The focus starts on its first control and goes back afterwards. */
export default function ModalDialog({ role = 'dialog', labelledBy, describedBy, onClose, children }: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const trigger = document.activeElement as HTMLElement | null;
    // Chrome closes it on a second Escape in a row, even when `onClose` kept it on the page.
    const _reopen = () => { if (!dialog.open) dialog.showModal(); };
    dialog.showModal();
    dialog.addEventListener('close', _reopen);
    return () => {
      dialog.removeEventListener('close', _reopen);
      dialog.close();
      trigger?.focus({ preventScroll: true });
    };
  }, []);

  return (
    // The explicit role keeps the body scroll lock in globals.css.
    <dialog ref={dialogRef} role={role} aria-labelledby={labelledBy} aria-describedby={describedBy}
      onCancel={event => { event.preventDefault(); onClose(); }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md space-y-4 overflow-y-auto rounded-2xl border border-sage/50 bg-felt-panel p-5 text-paper shadow-xl backdrop:bg-felt-inset/80 sm:p-6">
      {children}
    </dialog>
  );
}

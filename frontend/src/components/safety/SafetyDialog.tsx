'use client';

import { useId, useLayoutEffect, useRef } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import type { AgeGroup } from '@/lib/safetyAnswer';
import AgeRulesForm from './AgeRulesForm';
import SuspendedText from './SuspendedText';

export type SafetyStep = { kind: 'rules'; failed?: boolean } | { kind: 'refused' | 'checking' } | { kind: 'suspended'; until: number | null };

const _TITLES = {
  rules: 'safety.rules.title',
  refused: 'safety.refused',
  checking: 'safety.checking',
  suspended: 'safety.suspended.title',
} as const;

/** Give it the step's kind as `key`: a screen reader only reads a new step when the dialog opens again. */
export default function SafetyDialog({ step, onAnswer, onClose }: {
  step: SafetyStep;
  onAnswer: (group: AgeGroup) => Promise<unknown>;
  onClose: () => void;
}) {
  useLanguage();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const trigger = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => { dialog.close(); trigger?.focus({ preventScroll: true }); };
  }, []);

  return (
    // The explicit role keeps the body scroll lock in globals.css.
    <dialog ref={dialogRef} role="dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose(); }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md space-y-4 overflow-y-auto rounded-2xl border border-sage/50 bg-felt-panel p-5 text-paper shadow-xl backdrop:bg-felt-inset/80 sm:p-6">
      <h2 id={titleId} role={step.kind === 'checking' ? 'status' : undefined} className="text-xl font-bold leading-snug">{t(_TITLES[step.kind])}</h2>
      {step.kind === 'rules' && <AgeRulesForm onAnswer={onAnswer} notSaved={step.failed} />}
      {step.kind === 'suspended' && <SuspendedText until={step.until} />}
      <button type="button" onClick={onClose}
        className="min-h-11 w-full rounded-xl border border-sage px-4 py-2 font-semibold text-paper hover:bg-felt-hover">
        {t('safety.close')}
      </button>
    </dialog>
  );
}

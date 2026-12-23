'use client';

import { useId } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import type { AgeGroup } from '@/lib/safetyAnswer';
import AgeRulesForm from './AgeRulesForm';
import ModalDialog from './ModalDialog';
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

  return (
    <ModalDialog labelledBy={titleId} onClose={onClose}>
      <h2 id={titleId} role={step.kind === 'checking' ? 'status' : undefined} className="text-xl font-bold leading-snug">{t(_TITLES[step.kind])}</h2>
      {step.kind === 'rules' && <AgeRulesForm onAnswer={onAnswer} notSaved={step.failed} />}
      {step.kind === 'suspended' && <SuspendedText until={step.until} />}
      <button type="button" onClick={onClose}
        className="min-h-11 w-full rounded-xl border border-sage px-4 py-2 font-semibold text-paper hover:bg-felt-hover">
        {t('safety.close')}
      </button>
    </ModalDialog>
  );
}

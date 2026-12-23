'use client';

import { useEffect, useState } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { isNameRefusal } from '@/lib/safetyAnswer';
import { getSuggestedNames } from '@/lib/safetyApi';

/** Offers names from the server's own list, one at a time. */
export default function NamePicker({ onPick }: { onPick: (name: string) => unknown }) {
  useLanguage();
  const [names, setNames] = useState<string[]>([]);
  const [load, setLoad] = useState(0);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<'unavailable' | 'refused' | 'saveFailed' | null>(null);
  const name = names[0];

  useEffect(() => {
    let active = true;
    getSuggestedNames().then(
      next => { if (active) setNames(next); },
      () => { if (active) setProblem('unavailable'); },
    );
    return () => { active = false; };
  }, [load]);

  function _another() {
    setProblem(null);
    if (names.length > 1) setNames(names.slice(1));
    else setLoad(count => count + 1);
  }

  async function _use() {
    setProblem(null);
    setSaving(true);
    try {
      await onPick(name);
    } catch (error) {
      setProblem(isNameRefusal(error) ? 'refused' : 'saveFailed');
    }
    setSaving(false);
  }

  return (
    <div className="space-y-4">
      <p aria-live="polite" className="flex min-h-14 items-center justify-center rounded-xl bg-felt-inset px-4 py-3 text-center text-xl font-semibold text-paper">
        {name ?? '…'}
      </p>
      {problem && <p role="alert" className="text-sm text-red-400">
        {problem === 'saveFailed' ? t('account.saveFailed') : problem === 'refused' ? t('safety.name.refused') : t('safety.name.unavailable')}
      </p>}
      <div className="flex flex-col gap-3">
        <button type="button" disabled={!name || saving} onClick={_use}
          className="min-h-11 rounded-xl bg-copper px-4 py-2 font-semibold text-felt enabled:hover:bg-copper-hover disabled:opacity-60">
          {t('safety.name.use')}
        </button>
        <button type="button" disabled={saving} onClick={_another}
          className="min-h-11 rounded-xl border border-sage px-4 py-2 font-semibold text-paper hover:bg-felt-hover disabled:opacity-60">
          {t('safety.name.another')}
        </button>
      </div>
    </div>
  );
}

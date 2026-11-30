'use client';

import { lazy, Suspense, useState, type FormEvent } from 'react';
import { useAccountProfile } from '@/contexts/AccountContext';
import { t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import AvatarPicker from './AvatarPicker';
import { CREATURE_NAMES } from './creatures/kind';
import LanguageControl from './LanguageControl';

const CustomTaunts = lazy(() => import('./CustomTaunts'));

export default function AccountPreferences() {
  const account = useAccountProfile();
  const [openedTaunts, setOpenedTaunts] = useState(false);
  if (!account) return null;
  if (account.failed) return <button type="button" onClick={account.retry}>{t('account.retrySettings')}</button>;
  if (!account.profile) return <p role="status">{t('shared.loading')}</p>;
  return <>
    <PreferencesForm profile={account.profile} save={account.save} />
    <details className="border-t border-sage/40 pt-2"
      onToggle={event => { if (event.currentTarget.open) setOpenedTaunts(true); }}>
      <summary className="min-h-11 py-3 font-semibold">{t('taunts.title')}</summary>
      {openedTaunts && <Suspense fallback={<p role="status">{t('shared.loading')}</p>}>
        <CustomTaunts avatarId={account.profile.avatar_id} />
      </Suspense>}
    </details>
  </>;
}

type LoadedAccount = NonNullable<ReturnType<typeof useAccountProfile>>;

function PreferencesForm({ profile, save }: {
  profile: NonNullable<LoadedAccount['profile']>;
  save: LoadedAccount['save'];
}) {
  const activeLanguage = useLanguage();
  const [name, setName] = useState(profile.display_name);
  const [avatar, setAvatar] = useState(profile.avatar_id);
  const [language, setLanguage] = useState(profile.default_language ?? activeLanguage);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const nameError = name.trim() === profile.display_name ? null : validateDisplayName(name);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (nameError || status === 'saving') return;
    setStatus('saving');
    try {
      await save({
        ...(name.trim() !== profile.display_name && { display_name: name.trim() }),
        ...(avatar !== profile.avatar_id && { avatar_id: avatar }),
        ...(language !== profile.default_language && { default_language: language }),
      });
      setName(name.trim());
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  }

  return (
    <form onSubmit={submit} className="pb-6">
      <fieldset disabled={status === 'saving'} className="space-y-5">
        <label className="block">{t('guest.displayName')}
          <input className="mt-1 block min-h-11 w-full rounded-md border border-sage bg-felt px-3 py-2 text-paper"
            value={name} maxLength={DISPLAY_NAME_MAX_LENGTH} required
            aria-invalid={!!nameError} aria-describedby={nameError ? 'settings-name-error' : undefined}
            onChange={event => { setName(event.target.value); setStatus('idle'); }} />
        </label>
        {nameError && <p role="alert" id="settings-name-error">{nameError}</p>}
        <div className="[&>label]:grid [&>label]:gap-1 [&>label]:justify-normal">
          <LanguageControl value={language} label={t('account.defaultLanguage')}
            onChange={next => { setLanguage(next); setStatus('idle'); }} />
        </div>
        <div>
          <p className="mb-2 flex items-baseline justify-between">{t('account.defaultAvatar')}
            {avatar && AVATAR_IDS.includes(avatar) &&
              <span className="text-sm text-paper-muted">{CREATURE_NAMES[getAvatarCreature(avatar, '')]}</span>}
          </p>
          <AvatarPicker value={avatar} onChange={id => { setAvatar(id); setStatus('idle'); }} />
        </div>
        <button type="submit" className="min-h-11 w-full rounded-lg bg-copper px-4 py-2 font-semibold text-felt disabled:opacity-60"
          disabled={!!nameError || (name.trim() === profile.display_name && avatar === profile.avatar_id && language === profile.default_language)}>
          {t('account.saveSettings')}
        </button>
      </fieldset>
      {status === 'saved' && <p role="status">{t('account.settingsSaved')}</p>}
      {status === 'error' && <p role="alert">{t('account.saveFailed')}</p>}
    </form>
  );
}

'use client';

import { useState, type FormEvent } from 'react';
import { useAccountProfile } from '@/contexts/AccountContext';
import { t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import AvatarPicker from './AvatarPicker';
import LanguageControl from './LanguageControl';
import CustomTaunts from './CustomTaunts';

export default function AccountPreferences() {
  const account = useAccountProfile();
  if (!account) return null;
  if (account.failed) return <button type="button" onClick={account.retry}>{t('account.retrySettings')}</button>;
  if (!account.profile) return <p role="status">{t('shared.loading')}</p>;
  return <><PreferencesForm profile={account.profile} save={account.save} /><CustomTaunts avatarId={account.profile.avatar_id} /></>;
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
    <form onSubmit={submit} className="mb-3 border-b border-sage/40 pb-3">
      <fieldset disabled={status === 'saving'} className="space-y-3">
        <label className="block">{t('guest.displayName')}
          <input className="mt-1 block w-full rounded-md border border-sage bg-felt px-2 py-1 text-paper"
            value={name} maxLength={DISPLAY_NAME_MAX_LENGTH} required
            onChange={event => { setName(event.target.value); setStatus('idle'); }} />
        </label>
        {nameError && <p role="alert">{nameError}</p>}
        <LanguageControl value={language} label={t('account.defaultLanguage')}
          onChange={next => { setLanguage(next); setStatus('idle'); }} />
        <div>
          <p>{t('account.defaultAvatar')}</p>
          <AvatarPicker value={avatar} onChange={id => { setAvatar(id); setStatus('idle'); }} />
        </div>
        <button type="submit" className="rounded-lg bg-copper px-3 py-2 font-semibold text-felt disabled:opacity-60"
          disabled={!!nameError || (name.trim() === profile.display_name && avatar === profile.avatar_id && language === profile.default_language)}>
          {t('account.saveSettings')}
        </button>
      </fieldset>
      {status === 'saved' && <p role="status">{t('account.settingsSaved')}</p>}
      {status === 'error' && <p role="alert">{t('account.saveFailed')}</p>}
    </form>
  );
}

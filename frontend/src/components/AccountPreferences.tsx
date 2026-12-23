'use client';

import { lazy, Suspense, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { useRewards } from '@/contexts/RewardsContext';
import { useAccountProfile } from '@/contexts/AccountContext';
import { useSafety } from '@/contexts/SafetyContext';
import { isNameRefusal } from '@/lib/safetyAnswer';
import { t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import RewardCollection from './RewardCollection';
import LanguageControl from './LanguageControl';
import VolumeSlider from './VolumeSlider';
import NamePicker from './safety/NamePicker';

const CustomTaunts = lazy(() => import('./CustomTaunts'));

export default function AccountPreferences() {
  const account = useAccountProfile();
  const { progress } = useRewards();
  const { ageGroup, needs, ready, restrictionOn, requireReady } = useSafety();
  const [openedTaunts, setOpenedTaunts] = useState(false);
  if (!account) return null;
  if (account.failed) return <button type="button" onClick={account.retry}>{t('account.retrySettings')}</button>;
  if (!account.profile) return <p role="status">{t('shared.loading')}</p>;

  async function _openTaunts(details: HTMLDetailsElement) {
    // A suspension keeps the player from writing lines, never from clearing one.
    if (ready || ((!needs || needs === 'name') && restrictionOn('lines')) || await requireReady()) setOpenedTaunts(true);
    else details.open = false;
  }

  return <>
    {ageGroup !== 'adult' && <AppMadeName name={account.profile.display_name} save={account.save} />}
    <PreferencesForm profile={account.profile} save={account.save} />
    <VolumeSlider className="block rounded-xl border border-sage bg-felt-inset px-3 py-2 text-paper accent-gold [&_.menu-value]:text-gold!" />
    <Suspense><SettingsCollection /></Suspense>
    {ageGroup !== '13_to_17' && <details className="settings-disclosure"
      onToggle={event => { if (event.currentTarget.open) void _openTaunts(event.currentTarget); }}>
      <summary>{t('taunts.title')}</summary>
      {openedTaunts && <Suspense fallback={<p role="status">{t('shared.loading')}</p>}>
        <CustomTaunts avatarId={progress?.equipped.avatarId ?? account.profile.avatar_id} />
      </Suspense>}
    </details>}
  </>;
}

/** The name row for an account that is not known to be an adult's. */
function AppMadeName({ name, save }: { name: string; save: LoadedAccount['save'] }) {
  const { ageGroup, requireReady, refresh } = useSafety();
  const [picking, setPicking] = useState(false);
  async function _pick(display_name: string) {
    await save({ display_name });
    await refresh();
    setPicking(false);
  }
  return (
    <section className="space-y-3 pb-5">
      <p>{t('guest.displayName')}<strong className="mt-1 block text-lg">{name}</strong></p>
      {picking && !ageGroup && <p role="alert">{t('safety.uncheckedAccount')}</p>}
      {picking && ageGroup === '13_to_17' ? <NamePicker onPick={_pick} /> : (
        <button type="button" className="min-h-11 w-full rounded-xl border border-sage px-4 py-2 font-semibold text-paper hover:bg-felt-hover"
          onClick={async () => { if (await requireReady()) setPicking(true); }}>
          {t('home.changeDisplayName')}
        </button>
      )}
    </section>
  );
}

function SettingsCollection() {
  const rewardId = useSearchParams()?.get('reward');
  const { catalog } = useRewards();
  const reward = catalog.find(row => row.id === rewardId);
  return <RewardCollection key={reward?.id} initialReward={reward} />;
}

type LoadedAccount = NonNullable<ReturnType<typeof useAccountProfile>>;

function PreferencesForm({ profile, save }: {
  profile: NonNullable<LoadedAccount['profile']>;
  save: LoadedAccount['save'];
}) {
  const activeLanguage = useLanguage();
  const typesName = useSafety().ageGroup === 'adult';
  const [name, setName] = useState(profile.display_name);
  const [language, setLanguage] = useState(profile.default_language ?? activeLanguage);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error' | 'refused'>('idle');
  const renamed = typesName && name.trim() !== profile.display_name;
  const nameError = renamed ? validateDisplayName(name) : null;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (nameError || status === 'saving') return;
    setStatus('saving');
    try {
      await save({
        ...(renamed && { display_name: name.trim() }),
        ...(language !== profile.default_language && { default_language: language }),
      });
      setName(name.trim());
      setStatus('saved');
    } catch (error) {
      setStatus(isNameRefusal(error) ? 'refused' : 'error');
    }
  }

  return (
    <form onSubmit={submit} className="pb-6">
      <fieldset disabled={status === 'saving'} className="space-y-5">
        {typesName && <><label className="block">{t('guest.displayName')}
          <input className="mt-1 block min-h-11 w-full rounded-xl border border-sage bg-felt px-3 py-2 text-paper"
            value={name} maxLength={DISPLAY_NAME_MAX_LENGTH} required
            aria-invalid={!!nameError} aria-describedby={nameError ? 'nickname-audience settings-name-error' : 'nickname-audience'}
            onChange={event => { setName(event.target.value); setStatus('idle'); }} />
        </label>
        <p id="nickname-audience" className="text-sm text-paper-muted">{t('account.nicknameAudience')}</p>
        {nameError && <p role="alert" id="settings-name-error">{nameError}</p>}</>}
        <div className="[&>label]:grid [&>label]:gap-1 [&>label]:justify-normal [&_select]:rounded-xl">
          <LanguageControl value={language} label={t('account.defaultLanguage')}
            onChange={next => { setLanguage(next); setStatus('idle'); }} />
        </div>
        <button type="submit" className="min-h-11 w-full rounded-xl bg-copper px-4 py-2 font-semibold text-felt disabled:opacity-60"
          disabled={!!nameError || (!renamed && language === profile.default_language)}>
          {t('account.saveSettings')}
        </button>
      </fieldset>
      {status === 'saved' && <p role="status">{t('account.settingsSaved')}</p>}
      {status === 'error' && <p role="alert">{t('account.saveFailed')}</p>}
      {status === 'refused' && <p role="alert">{t('safety.name.refused')}</p>}
    </form>
  );
}

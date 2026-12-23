'use client';

import Link from 'next/link';
import Translate from '@/components/Translate';
import { t } from '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import Avatar from '@/components/Avatar';
import AccountControls from '@/components/AccountControls';
import LanguageControl from '@/components/LanguageControl';
import VolumeSlider from '@/components/VolumeSlider';
import { isAndroidBuild, safetyPath } from '@/lib/appPaths';
import { AVATAR_IDS, getLegendaryCreature } from '@/utils/avatar';
import styles from './Guide.module.css';

export default function ProfilePanel({ guestName, changeDisabled, onChangeName }: {
  guestName?: string;
  changeDisabled: boolean;
  onChangeName: () => void;
}) {
  const { session, displayName } = useAccount();
  const PageLink = isAndroidBuild() ? 'a' : Link;
  const avatar = useAccountProfile()?.profile?.avatar_id;
  const profileIcon = session && avatar && (AVATAR_IDS.includes(avatar) || getLegendaryCreature(avatar))
    ? <Avatar avatarId={avatar} displayName={displayName ?? ''} variant="platform" />
    : <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
        <circle cx="12" cy="8" r="3.4" />
        <path d="M4.8 20a7.2 7.2 0 0 1 14.4 0" />
      </svg>;
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const showSignInError = useCallback(() => {
    setOpen(true);
    trigger.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    function _dismissOutside(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', _dismissOutside);
    return () => document.removeEventListener('pointerdown', _dismissOutside);
  }, [open]);

  return (
    <div ref={container} className={styles.profile}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          setOpen(false);
          trigger.current?.focus();
        }
      }}>
      <button type="button" ref={trigger} className={styles.profileButton}
        aria-label={t('home.profile')} title={t('home.profile')} aria-expanded={open} aria-controls="home-profile"
        onClick={() => setOpen(value => !value)}>
        {profileIcon}
      </button>
      <div id="home-profile" className={styles.profilePanel} hidden={!open}>
        {session && <div className={styles.identity}>
          <div aria-hidden="true">{profileIcon}</div>
          <p><strong className="block text-base">{displayName}</strong>
            <span className="text-xs text-paper-muted">{t('account.signedIn')}</span></p>
        </div>}
        {!session && guestName && (
          <div className={styles.guest}>
            <span><Translate i18nKey="account.playingAs" values={{ name: guestName }} components={{ name: <strong /> }} /></span>
            <button type="button" aria-label={t('home.changeDisplayName')} disabled={changeDisabled}
              onClick={onChangeName}>{t('home.change')}</button>
          </div>
        )}
        {!session && <LanguageControl />}
        {open && <VolumeSlider className="my-2 block rounded-md border border-sage px-3 py-2 text-paper accent-gold [&_.menu-value]:text-gold!" />}
        <PageLink className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href={safetyPath()}>
          {t('safety.page.title')}<span aria-hidden="true">›</span>
        </PageLink>
        <AccountControls showLegalNote visible={open} onSignInFailure={showSignInError} />
        {session && isAndroidBuild() && <a className="px-2 text-sm text-paper-muted underline" href="/privacy.html#delete-account">
          {t('account.requestAccountDeletion')}
        </a>}
      </div>
    </div>
  );
}

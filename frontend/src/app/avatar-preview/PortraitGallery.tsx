'use client';

import Image from 'next/image';
import { useRef } from 'react';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import { t } from '@/lib/i18n';
import { storyPortrait } from '@/lib/storyPortraits';
import { getAvatarCreature } from '@/utils/avatar';
import styles from './page.module.css';

export default function PortraitGallery({ avatars, onPick, busy }: {
  avatars: readonly string[]; onPick: (id: string) => void; busy: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" onClick={() => dialog.current?.showModal()}>{t('stretchalot.closeUp')}</button>
    <dialog ref={dialog} className={styles.gallery} aria-labelledby="portrait-gallery-title">
      <header>
        <h2 id="portrait-gallery-title">{t('rewards.avatars')}</h2>
        <button type="button" onClick={() => dialog.current?.close()}>{t('rewards.close')}</button>
      </header>
      <div className={styles.figures}>
        {avatars.map((id, index) => {
          const kind = getAvatarCreature(id, '');
          return <button key={id} type="button" disabled={busy}
            aria-label={`${t('preview.asker')} · ${CREATURE_NAMES[kind]}`}
            onClick={() => { onPick(id); dialog.current?.close(); }}>
            <Image src={storyPortrait(kind)} alt="" width={640} height={640}
              loading={index < 6 ? 'eager' : 'lazy'} unoptimized />
            <strong>{CREATURE_NAMES[kind]}</strong>
            <span>{t(`avatarRoles.${kind}`)}</span>
          </button>;
        })}
      </div>
    </dialog>
  </>;
}

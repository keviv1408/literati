'use client';

import { useEffect, useRef, useState } from 'react';
import { isMuted } from '@/lib/audio';
import { useLanguage } from '@/hooks/useLanguage';
import { hasTableVoice, tableVoiceUrl, voiceFolder } from '@/lib/tableSpeech';
import { t } from '@/lib/i18n';
import { soundManager } from '@/lib/soundManager';
import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import Avatar from './Avatar';
import styles from './AvatarPlatform.module.css';
import { CREATURE_NAMES, type CreatureKind } from './creatures/kind';

interface AvatarPickerProps {
  value: string | null;
  taken?: (string | null | undefined)[];
  onChange: (avatarId: string) => void;
}

export default function AvatarPicker({ value, taken, onChange }: AvatarPickerProps) {
  const language = useLanguage();
  const [selection, setSelection] = useState({ id: '', count: 0 });
  const preview = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const audio = preview.current;
    return () => { if (audio?.hasAttribute('src')) audio.pause(); };
  }, [language]);

  function _preview(creature: CreatureKind) {
    const audio = preview.current;
    if (!audio || isMuted() || soundManager.volume === 0) return;
    const locale = hasTableVoice(language) ? language : 'en';
    audio.src = tableVoiceUrl(locale, voiceFolder(locale, creature) + '/preview');
    audio.volume = soundManager.volume;
    void audio.play()?.catch(() => {});
  }

  return (
    <div role="group" aria-label={t('lobby.yourAvatar')} className={styles.grid} data-testid="avatar-picker">
      <audio ref={preview} preload="none" />
      {AVATAR_IDS.map(id => {
        const creature = getAvatarCreature(id, '');
        const name = CREATURE_NAMES[creature];
        return (
          <button key={id} type="button" aria-label={name} title={name}
            disabled={taken?.includes(id)} aria-pressed={value === id} className={styles.option}
            data-shaking={selection.id === id ? '' : undefined}
            onAnimationEnd={() => setSelection(active => active.id === id ? { ...active, id: '' } : active)}
            onClick={() => {
              const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
              setSelection(previous => ({ id: reduceMotion ? '' : id, count: previous.count + 1 }));
              onChange(id);
              _preview(creature);
            }}>
            <Avatar key={selection.id === id ? selection.count : 0} displayName="" avatarId={id} variant="picker" />
          </button>
        );
      })}
    </div>
  );
}

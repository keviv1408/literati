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
  const [shaking, setShaking] = useState<string | null>(null);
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

  function _stop(id: string) {
    setShaking(active => active === id ? null : active);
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
            data-shaking={shaking === id ? '' : undefined}
            onPointerEnter={() => setShaking(id)}
            onPointerLeave={event => { if (event.pointerType !== 'touch') _stop(id); }}
            onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setShaking(id); }}
            onBlur={() => _stop(id)}
            onAnimationEnd={() => _stop(id)}
            onClick={() => {
              onChange(id);
              _preview(creature);
            }}>
            <Avatar displayName="" avatarId={id} variant="picker" />
          </button>
        );
      })}
    </div>
  );
}

'use client';

import { useState } from 'react';
import { useAvatarPreview } from '@/hooks/useAvatarPreview';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { avatarPreviewCaption } from '@/lib/legendaryVoice';
import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import Avatar from './Avatar';
import styles from './AvatarPlatform.module.css';
import { CREATURE_NAMES } from './creatures/kind';

interface AvatarPickerProps {
  value: string | null;
  taken?: (string | null | undefined)[];
  onChange: (avatarId: string) => void;
}

export default function AvatarPicker({ value, taken, onChange }: AvatarPickerProps) {
  const language = useLanguage();
  const playPreview = useAvatarPreview();
  const [selection, setSelection] = useState({ id: '', count: 0 });
  const [preview, setPreview] = useState<{ roomValue: string | null; requests: string[] }>({
    roomValue: value, requests: [],
  });
  if (preview.roomValue !== value) {
    // An earlier tap can reach the room before the avatar currently speaking.
    const acknowledged = preview.requests.findIndex(id => id === value);
    setPreview({ roomValue: value, requests: acknowledged < 0 ? [] : preview.requests.slice(acknowledged + 1) });
  }
  const previewId = preview.requests.at(-1) ?? value;
  const selected = previewId && AVATAR_IDS.includes(previewId) ? getAvatarCreature(previewId, '') : undefined;
  const caption = selected && avatarPreviewCaption(selected, language);

  return (
    <div role="group" aria-label={t('lobby.yourAvatar')} className={styles.grid} data-testid="avatar-picker">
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
              if (previewId !== id) setPreview({ roomValue: value, requests: [...preview.requests, id] });
              onChange(id);
              playPreview(creature);
            }}>
            <Avatar key={selection.id === id ? selection.count : 0} displayName="" avatarId={id} variant="picker" />
          </button>
        );
      })}
      {selected && caption && <p className={styles.caption} aria-live="polite">
        <strong>{CREATURE_NAMES[selected]}</strong> <span>{caption}</span>
      </p>}
    </div>
  );
}

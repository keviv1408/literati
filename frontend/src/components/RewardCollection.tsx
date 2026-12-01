'use client';
import { useState } from 'react';
import { useRewards, playSlyVoice } from '@/contexts/RewardsContext';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import { CREATURE_NAMES } from './creatures/kind';
import styles from './AvatarPlatform.module.css';
import Avatar from './Avatar';
import PlayingCard from './PlayingCard';

export default function RewardCollection({
  onAvatar,
  taken = [],
  roomAvatar,
  rematchRoundId,
}: {
  rematchRoundId?: string;
  roomAvatar?: string | null;
  onAvatar?: (id: string) => void;
  taken?: (string | null | undefined)[];
}) {
  useLanguage();
  const { catalog, progress, total, equip } = useRewards();
  const [preview, setPreview] = useState('');
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  async function select(id: string, avatar: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      await equip(avatar ? { avatarId: id, rematchRoundId } : { deckId: id });
      if (avatar) onAvatar?.(id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="w-full rounded-lg border border-sage/40 p-3 text-start">
      <summary className="cursor-pointer font-semibold">{t('rewards.collection')}</summary>
      {(['avatar', 'deck'] as const).map((kind) => {
        const avatar = kind === 'avatar';
        const ids = avatar ? ['avatar-13', ...AVATAR_IDS] : ['last-train-home', 'impossible-hotel'];
        const equipped = avatar ? progress?.equipped.avatarId : progress?.equipped.deckId;
        return (
          <section key={kind} className="mt-3">
            <h3 className="font-semibold">{t(avatar ? 'rewards.avatars' : 'rewards.decks')}</h3>
            {ids
              .sort((a, b) => Number(b === equipped) - Number(a === equipped))
              .map((id) => {
                const name =
                  id === 'avatar-13'
                    ? 'Sly'
                    : avatar
                      ? CREATURE_NAMES[getAvatarCreature(id, '')]
                      : id === 'last-train-home'
                        ? 'Last Train Home'
                        : 'Impossible Hotel';
                const required = catalog.find((row) => row.id === id)?.games ?? 0;
                const owned = !!progress && (!required || progress.owned.includes(id));
                return (
                  <div key={id} className="border-b border-sage/25 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {preview === id && id === 'avatar-13' ? (
                        <span className={styles.greeting} aria-hidden="true" />
                      ) : (
                        avatar && <Avatar avatarId={id} displayName={name} size="sm" />
                      )}
                      <button
                        type="button"
                        className="min-h-10 underline"
                        aria-label={t('rewards.preview', { name })}
                        onClick={() => {
                          setPreview(preview === id ? '' : id);
                          if (id === 'avatar-13') playSlyVoice('preview');
                        }}
                      >
                        {name}
                      </button>
                      {equipped === id && (!avatar || !onAvatar || roomAvatar === id) ? (
                        <span>{t('rewards.equipped')}</span>
                      ) : owned ? (
                        <button
                          type="button"
                          disabled={busy || taken.includes(id)}
                          onClick={() => void select(id, avatar)}
                        >
                          {t(taken.includes(id) ? 'rewards.taken' : 'rewards.equip')}
                        </button>
                      ) : (
                        required > 0 && (
                          <span>
                            {t('rewards.games', { count: Math.min(total, required), goal: required })}
                          </span>
                        )
                      )}
                    </div>
                    {preview === id &&
                      (avatar ? (
                        <iframe
                          className="h-[30rem] w-full border-0"
                          title={name}
                          src={'/avatar-preview?avatar=' + encodeURIComponent(id)}
                        />
                      ) : (
                        <div className="flex gap-1 py-2">
                          {['1_s', '7_d', '12_h'].map((card) => (
                            <PlayingCard key={card} cardId={card} deckId={id} />
                          ))}
                        </div>
                      ))}
                  </div>
                );
              })}
          </section>
        );
      })}
      {failed && <p role="alert">{t('account.saveFailed')}</p>}
    </details>
  );
}

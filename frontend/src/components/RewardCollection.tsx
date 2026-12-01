'use client';
import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { useLanguage } from '@/hooks/useLanguage';
import { rewardName } from '@/lib/rewardNames';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { AVATAR_IDS, getAvatarCreature, getLegendaryCreature } from '@/utils/avatar';
import { CREATURE_NAMES } from './creatures/kind';
import styles from './AvatarPlatform.module.css';
import AccountControls from './AccountControls';
import Avatar from './Avatar';
import AgentHueIntroduction from './AgentHueIntroduction';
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
  useEffect(() => () => stopLegendaryVoice('preview'), []);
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
    <details onToggle={(event) => {
      if (!event.currentTarget.open) {
        stopLegendaryVoice('preview');
        setPreview('');
      }
    }} className="w-full rounded-lg border border-sage/40 p-3 text-start">
      <summary className="cursor-pointer font-semibold">{t('rewards.collection')}</summary>
      {(['avatar', 'deck'] as const).map((kind) => {
        const avatar = kind === 'avatar';
        const released = catalog.filter((row) => row.kind === kind).map((row) => row.id);
        const ids = [...released, ...(avatar ? AVATAR_IDS : ['impossible-hotel'])];
        const equipped = avatar ? progress?.equipped.avatarId : progress?.equipped.deckId;
        return (
          <section key={kind} className="mt-3">
            <h3 className="font-semibold">{t(avatar ? 'rewards.avatars' : 'rewards.decks')}</h3>
            {ids
              .sort((a, b) => Number(b === equipped) - Number(a === equipped))
              .map((id) => {
                const legendary = getLegendaryCreature(id);
                const name = avatar && !legendary ? CREATURE_NAMES[getAvatarCreature(id, '')] : rewardName(id);
                const required = catalog.find((row) => row.id === id)?.games ?? 0;
                const owned = !!progress && (!required || progress.owned.includes(id));
                return (
                  <div key={id} className="border-b border-sage/25 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {preview === id && legendary && legendary !== 'agent-hue' ? (
                        <span data-creature={legendary} className={styles.greeting} aria-hidden="true" />
                      ) : (
                        avatar && <Avatar avatarId={id} displayName={name} size="sm" />
                      )}
                      <button
                        type="button"
                        className="min-h-10 underline"
                        aria-label={t('rewards.preview', { name })}
                        onClick={() => {
                          stopLegendaryVoice('preview');
                          setPreview(preview === id ? '' : id);
                          if (legendary && legendary !== 'agent-hue' && preview !== id) playLegendaryVoice(legendary, 'preview');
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
                    {preview === id && onAvatar && !progress && required > 0 && total >= required && !isAndroidBuild() && (
                      <AccountControls signInOnly signInLabel={t('rewards.signEquip')} />
                    )}
                    {preview === id && legendary && (legendary === 'agent-hue'
                      ? <AgentHueIntroduction mode="preview" />
                      : <p>{t(`rewards.${legendary}.preview`)}</p>)}
                    {preview === id &&
                      (avatar ? (
                        <iframe
                          className="h-[30rem] w-full border-0"
                          title={name}
                          src={id === 'avatar-16' ? '/avatar-preview/sir-stretchalot' : '/avatar-preview?avatar=' + encodeURIComponent(id)}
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

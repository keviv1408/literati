'use client';

import { t } from '@/lib/i18n';
import Translate from '@/components/Translate';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { playerError } from '@/lib/playerError';
import CardFan from '@/components/CardFan';
import { useEffect, useState } from 'react';
import Avatar from '@/components/Avatar';
import { BlockedTag } from '@/components/safety/SafetyActions';
import { useAccount } from '@/contexts/AccountContext';
import { useSafety } from '@/contexts/SafetyContext';
import { loadGuestSession } from '@/lib/guestSession';
import { getMyStats } from '@/lib/supabase/myStats';
import {
  ApiError,
  getProfileByUsername,
  type PublicProfile,
} from '@/lib/api';

function formatPercent(value: number): string {
  const percent = value * 100;
  if (Number.isInteger(percent)) return `${percent}%`;
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatDeclarationSuccess(profile: PublicProfile): string {
  if (profile.declarationsAttempted === 0) return '—';
  return formatPercent(
    profile.declarationsCorrect / profile.declarationsAttempted,
  );
}

function StatCard({
  label,
  value,
}: {
  label: string;
  value: string | number;
}) {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3">
      <dt className="text-sm font-medium leading-snug text-slate-300">{label}</dt>
      <dd className="text-2xl font-bold tabular-nums text-white">{value}</dd>
    </div>
  );
}

export function LoadingState() {
  return (
    <div
      role="status"
      aria-label={t('profile.loadingAria')}
      className="flex min-h-[18rem] flex-col items-center justify-center gap-3 rounded-3xl border border-slate-700/60 bg-slate-900/60 text-slate-300"
    >
      <CardFan />
      <p className="text-sm font-medium">{t('profile.loading')}</p>
    </div>
  );
}

/**
 * `username` is the name in the address, which is the one the server can look up. `name` is only what this visitor sees.
 * The page knows no player ID, so it learns of a block from its own button.
 */
function ProfileSafety({ username, name }: { username: string; name: string }) {
  const { block, openReport } = useSafety();
  const { session, displayName, loading } = useAccount();
  const [blocked, setBlocked] = useState(false);
  if (loading || (!session && !loadGuestSession()) || displayName?.toLowerCase() === username.toLowerCase()) return null;
  const target = { username, name };
  const button = 'min-h-11 rounded-lg border border-slate-600 px-4 text-sm font-semibold text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-emerald-300';
  return (
    <div className="flex flex-wrap items-center gap-2">
      {blocked ? <BlockedTag /> : (
        <button type="button" className={button} aria-label={t('safety.block.player', { name })}
          onClick={async () => { if (await block(target)) setBlocked(true); }}>
          {t('safety.block.action')}
        </button>
      )}
      <button type="button" className={button} onClick={() => openReport(target)}>{t('safety.report.name')}</button>
    </div>
  );
}

export function ProfileContent({ username, userId }: { username?: string; userId?: string }) {
  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useLocalizedMessage();

  useEffect(() => {
    let cancelled = false;

    const request = userId ? getMyStats(userId) : getProfileByUsername(username ?? '');
    request
      .then((response) => {
        if (cancelled) return;
        setProfile(response.profile);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
          setLoading(false);
          return;
        }

        if (err instanceof ApiError) {
          setError(() => playerError(err));
        } else {
          setError(() => t('profile.retry'));
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [username, userId, setError]);

  const stats = profile
    ? [
        { label: t('profile.gamesCompleted'), value: profile.gamesCompleted },
        { label: t('profile.winRate'), value: formatPercent(profile.winRate) },
        { label: t('profile.wins'), value: profile.wins },
        { label: t('profile.losses'), value: profile.losses },
        { label: t('profile.declarationsTotal'), value: profile.declarationsAttempted },
        { label: t('profile.declarationRate'), value: formatDeclarationSuccess(profile) },
        { label: t('profile.declarationsCorrect'), value: profile.declarationsCorrect },
        { label: t('profile.declarationsIncorrect'), value: profile.declarationsIncorrect },
      ]
    : [];

  if (loading) {
    return <LoadingState />;
  }

  if (notFound) {
    return (
      <section className="rounded-3xl border border-slate-700/60 bg-slate-900/70 px-6 py-12 text-center">
        <h1 className="text-3xl font-black text-white">{t('profile.notFoundTitle')}</h1>
        <p className="mt-3 text-sm text-slate-300">
          <Translate i18nKey={username ? "profile.notFoundNamed" : "profile.notFound"} values={{ username }} components={{ name: <span className="font-semibold text-emerald-300" /> }} />
        </p>
      </section>
    );
  }

  if (error) {
    return (
      <section
        role="alert"
        className="rounded-3xl border border-rose-800/60 bg-rose-950/40 px-6 py-8 text-center"
      >
        <h1 className="text-2xl font-black text-white">{t('profile.errorTitle')}</h1>
        <p className="mt-3 text-sm text-rose-200">{error}</p>
      </section>
    );
  }

  if (!profile) {
    return <LoadingState />;
  }

  return (
    <>
      <section className="rounded-3xl border border-slate-700/60 bg-slate-900/70 px-6 py-8 shadow-2xl shadow-slate-950/40">
        <div className="flex flex-col items-center gap-4 text-center sm:flex-row sm:text-left">
          <Avatar
            displayName={profile.displayName}
            avatarId={profile.avatarId}
            size="xl"
          />
          <div className="space-y-1">
            <p className="text-xs font-semibold uppercase tracking-[0.22em] text-emerald-300">
              {userId ? t('profile.myStats') : t('profile.public')}
            </p>
            <h1 className="text-4xl font-black tracking-tight text-white">
              {profile.displayName}
            </h1>
            <p className="text-sm text-slate-400">
              {t('profile.description')}
            </p>
          </div>
        </div>
      </section>

      <dl className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
        {stats.map((stat) => (
          <StatCard
            key={stat.label}
            label={stat.label}
            value={stat.value}
          />
        ))}
      </dl>
      {username && <ProfileSafety username={username} name={profile.displayName} />}
    </>
  );
}

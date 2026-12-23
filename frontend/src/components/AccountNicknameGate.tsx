'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import { useSafety } from '@/contexts/SafetyContext';
import { useRoomSocket } from '@/hooks/useRoomSocket';
import { loadRoomMembership } from '@/lib/roomMembership';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { isRetiredRoomLink } from '@/lib/roomJoinInput';
import { isNameRefusal } from '@/lib/safetyAnswer';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import AccountControls from './AccountControls';
import AgeRulesForm from './safety/AgeRulesForm';
import NamePicker from './safety/NamePicker';

export default function AccountNicknameGate({ children }: { children: ReactNode }) {
  const account = useAccountProfile();
  // Every way to the page goes through this one element. Choosing between two would mount a running game again.
  return account ? <SignedInGate account={account}>{children}</SignedInGate> : children;
}

function ReturningLobbySeat({ roomCode }: { roomCode: string }) {
  const { session } = useAccount();
  useRoomSocket({ roomCode, sessionId: session?.user.id ?? null, bearerToken: session?.access_token });
  return null;
}

function SignedInGate({ account, children }: {
  account: NonNullable<ReturnType<typeof useAccountProfile>>;
  children: ReactNode;
}) {
  const path = usePathname();
  const query = useSearchParams();
  useLanguage();
  const { needs, ageGroup, loading, requireReady, answer, refresh } = useSafety();
  const unknown = !loading && !needs && !ageGroup;
  // The Android app opens a game at `/?game=`.
  const inGame = path.startsWith('/game/') || (path === '/' && query.has('game'));
  const beforePlay = path === '/' || path.startsWith('/room/');
  const named = account.profile ? account.profile.nickname_suggestion === null && needs !== 'name' : account.failed;
  // A running game never waits for the profile, the rules or a new name.
  const opens = inGame || !beforePlay || named || (path !== '/' && isRetiredRoomLink(query));

  useEffect(() => {
    if (unknown && !opens) void requireReady();
  }, [unknown, opens, requireReady]);

  if (opens) return children;
  const mayJoin = !loading && needs !== 'rules' && needs !== 'refused';

  async function _saveName(name: string) {
    await account.save({ display_name: name });
    await refresh();
  }

  const lobby = /^\/room\/([a-z0-9]{6})\/?$/i.exec(path)?.[1].toUpperCase();

  return (
    <main className="grid min-h-dvh place-items-center bg-felt-glow px-4 py-8 text-paper">
      {mayJoin && lobby && loadRoomMembership(lobby) && <ReturningLobbySeat roomCode={lobby} />}
      <section className="w-full max-w-sm space-y-4 rounded-xl border border-sage/40 bg-felt-panel p-6">
        {!account.profile || loading ? <p role="status">{t('shared.loading')}</p> : <>
          {needs === 'rules' ? <>
            <h1 className="font-serif text-2xl">{t('safety.rules.title')}</h1>
            <AgeRulesForm onAnswer={answer} />
          </> : needs === 'refused' ? <h1 className="font-serif text-2xl">{t('safety.refused')}</h1>
          : unknown ? <>
            <p>{t('safety.uncheckedAccount')}</p>
            <button type="button" onClick={() => void requireReady()}
              className="min-h-11 w-full rounded-lg bg-copper px-4 py-2 font-semibold text-felt">
              {t('lobby.tryAgain')}
            </button>
          </>
          : ageGroup === '13_to_17' ? <>
            <h1 className="font-serif text-2xl">{t('account.publicNickname')}</h1>
            <p className="text-sm text-paper-muted">{t('account.nicknameAudience')}</p>
            <NamePicker onPick={_saveName} />
          </> : <NicknameForm suggestion={account.profile.nickname_suggestion ?? account.profile.display_name} save={_saveName} />}
          <AccountControls />
        </>}
      </section>
    </main>
  );
}

function NicknameForm({ suggestion, save }: { suggestion: string; save: (value: string) => Promise<void> }) {
  const [name, setName] = useState(suggestion);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<'refused' | 'unsaved' | null>(null);
  const error = validateDisplayName(name);

  async function _confirm(event: FormEvent) {
    event.preventDefault();
    if (saving || error) return;
    setFailed(null);
    setSaving(true);
    try {
      await save(name.trim());
    } catch (reason) {
      setFailed(isNameRefusal(reason) ? 'refused' : 'unsaved');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={_confirm} className="space-y-4">
      <h1 className="font-serif text-2xl"><label htmlFor="public-nickname">{t('account.publicNickname')}</label></h1>
      <p id="nickname-audience" className="text-sm text-paper-muted">{t('account.nicknameAudience')}</p>
      <input id="public-nickname" value={name} maxLength={DISPLAY_NAME_MAX_LENGTH} required
        aria-describedby={error ? 'nickname-audience nickname-error' : 'nickname-audience'}
        aria-invalid={!!error} disabled={saving} onChange={event => setName(event.target.value)}
        className="min-h-11 w-full rounded-md border border-sage bg-felt px-3 py-2" />
      {error && <p id="nickname-error">{error}</p>}
      <button type="submit" disabled={saving || !!error}
        className="min-h-11 w-full rounded-lg bg-copper px-4 py-2 font-semibold text-felt disabled:opacity-60">
        {t('account.confirmNickname')}
      </button>
      {failed && <p role="alert">{failed === 'refused' ? t('safety.name.refused') : t('account.saveFailed')}</p>}
    </form>
  );
}

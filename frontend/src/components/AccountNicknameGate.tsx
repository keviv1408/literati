'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import { useRoomSocket } from '@/hooks/useRoomSocket';
import { loadRoomMembership } from '@/lib/roomMembership';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { isRetiredRoomLink } from '@/lib/roomJoinInput';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import AccountControls from './AccountControls';

export default function AccountNicknameGate({ children }: { children: ReactNode }) {
  const account = useAccountProfile();
  const path = usePathname();
  useLanguage();
  const beforePlay = path === '/' || path.startsWith('/room/') || path.startsWith('/game/');
  if (!beforePlay || !account || account.profile?.nickname_suggestion === null) return children;
  if (!account.profile && account.failed) return children;

  return <PendingNickname account={account} path={path}>{children}</PendingNickname>;
}

function ReturningLobbySeat({ roomCode }: { roomCode: string }) {
  const { session } = useAccount();
  useRoomSocket({ roomCode, sessionId: session?.user.id ?? null, bearerToken: session?.access_token });
  return null;
}

function PendingNickname({ account, path, children }: {
  account: NonNullable<ReturnType<typeof useAccountProfile>>;
  path: string;
  children: ReactNode;
}) {
  const query = useSearchParams();
  if (path !== '/' && isRetiredRoomLink(query)) return children;
  const lobby = /^\/room\/([a-z0-9]{6})\/?$/i.exec(path)?.[1].toUpperCase();

  return (
    <main className="grid min-h-dvh place-items-center bg-felt-glow px-4 py-8 text-paper">
      {lobby && loadRoomMembership(lobby) && <ReturningLobbySeat roomCode={lobby} />}
      <section className="w-full max-w-sm space-y-4 rounded-xl border border-sage/40 bg-felt-panel p-6">
        {!account.profile ? <p role="status">{t('shared.loading')}</p> : <>
          <NicknameForm suggestion={account.profile.nickname_suggestion ?? account.profile.display_name}
            save={name => account.save({ display_name: name })} />
          <AccountControls />
        </>}
      </section>
    </main>
  );
}

function NicknameForm({ suggestion, save }: { suggestion: string; save: (value: string) => Promise<void> }) {
  const [name, setName] = useState(suggestion);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const error = validateDisplayName(name);

  async function _confirm(event: FormEvent) {
    event.preventDefault();
    if (saving || error) return;
    setFailed(false);
    setSaving(true);
    try {
      await save(name.trim());
    } catch {
      setFailed(true);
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
      {failed && <p role="alert">{t('account.saveFailed')}</p>}
    </form>
  );
}

'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { playerError } from '@/lib/playerError';
import Translate from '@/components/Translate';
import { t } from '@/lib/i18n';
import CardFan from '@/components/CardFan';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { useRouter } from 'next/navigation';
import { useGuestSession } from '@/hooks/useGuestSession';
import { useHydrated } from '@/hooks/useHydrated';
import { useAccount } from '@/contexts/AccountContext';
import HomeRewards from '@/components/home/HomeRewards';
import PlayOnPhone from '@/components/home/PlayOnPhone';
import ProfilePanel from '@/components/home/ProfilePanel';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety } from '@/contexts/SafetyContext';
import { recentPlayerRoomCodes } from '@/lib/roomMembership';
import { isKickedFromRoom } from '@/lib/kickedRooms';
import { HTTP_API_URL, getReturningRoom, type ReturningRoom } from '@/lib/api';
import { gamePath, isAndroidBuild, roomPath } from '@/lib/appPaths';
import { retryWithBackoff } from '@/lib/backoff';
import { loadGuestSession, needsGuestName } from '@/lib/guestSession';
import { loadSafetyAnswer } from '@/lib/safetyAnswer';
import { getSuggestedNames } from '@/lib/safetyApi';
import { markSharedInvite, parseRoomJoinInput } from '@/lib/roomJoinInput';
import TableGuide from '@/components/home/TableGuide';
import GuideCard from '@/components/home/GuideCard';
import styles from '@/components/home/Guide.module.css';
import CreateRoomModal, { createPrivateLobby } from '@/components/CreateRoomModal';

// A healthy backend answers well under this; a Render cold start takes 30s+.
const WAKE_NOTICE_DELAY_MS = 2000;
// Leaves room for a slow cold start before offering Retry.
const ROOM_CHECK_TIMEOUT_MS = 60_000;

export default function Home() {
  useLanguage();
  const isPublicHome = !isAndroidBuild();
  const router = useRouter();
  const { guestSession, hasName, ensureGuestName } = useGuestSession();
  const { session: account, loading: accountLoading, displayName: accountName } = useAccount();
  const { openModal, setGuestName } = useGuest();
  const { ready, requireReady, guard } = useSafety();

  const [pickerIdentity, setPickerIdentity] = useState<string | null>(null);
  const [isWakingServer, setIsWakingServer] = useState(false);
  const [startingBots, setStartingBots] = useState(false);
  const [botError, setBotError] = useLocalizedMessage();
  const [roomInput, setRoomInput] = useState('');
  const [invalidRoomInput, setInvalidRoomInput] = useState(false);
  const mounted = useHydrated();

  const [check, setCheck] = useState<{ identity: string; room: ReturningRoom | null; hosting: boolean; hostedLobby?: string; status?: 'checking' | 'failed' } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const recordHostConflict = useRef<((identity: string, room: ReturningRoom | null) => void) | null>(null);
  const identity = accountLoading ? undefined : account?.user.id ?? guestSession?.sessionId;
  const displayName = account ? accountName : guestSession?.displayName;
  const isCreateRoomOpen = Boolean(identity && pickerIdentity === identity);
  const current = check?.identity === identity ? check : null;
  const returning = current?.room;
  const checking = Boolean(identity && (!current || current.status === 'checking'));
  const checkFailed = current?.status === 'failed';
  const hostedLobby = current?.hostedLobby;
  const botsDisabled = !mounted || accountLoading || startingBots || checking;

  useEffect(() => {
    // The room that is being made would show up as one to return to.
    if (!identity || !displayName || startingBots) return;
    let cancelLookup: (() => void) | null = null;
    let hasResult = false;
    let timer: ReturnType<typeof setTimeout>;

    const session = { identity, displayName };

    function _recordRoomCheck(result: Awaited<ReturnType<typeof getReturningRoom>>) {
      hasResult = true;
      setCheck({ identity: session.identity, ...result });
      clearTimeout(timer);
      if (result.room || result.hosting) timer = setTimeout(refreshWhenVisible, 15000);
    }

    recordHostConflict.current = (hostIdentity, room) => {
      if (hostIdentity !== session.identity) return;
      cancelLookup?.();
      cancelLookup = null;
      hasResult = true;
      clearTimeout(timer);
      setCheck(previous => {
        const known = previous?.identity === hostIdentity ? previous : null;
        if (!room) {
          return { ...known, identity: hostIdentity, room: known?.room ?? null, hosting: true, status: 'checking' };
        }
        if (room.destination === 'lobby' && known?.room && known.room.code !== room.code) {
          return { identity: hostIdentity, hosting: true, room: known.room, hostedLobby: room.code };
        }
        return { identity: hostIdentity, hosting: true, room };
      });
      if (room) timer = setTimeout(refreshWhenVisible, 15000);
      else setAttempt(value => value + 1);
    };

    function refresh() {
      if (cancelLookup) return;
      clearTimeout(timer);
      cancelLookup = retryWithBackoff(async signal => {
        const codes = recentPlayerRoomCodes().filter(code => !isKickedFromRoom(code));
        const result = await getReturningRoom(session.displayName, session.identity, codes, account?.access_token, signal);
        if (signal.aborted) return false;
        cancelLookup = null;
        _recordRoomCheck(result);
        return true;
      }, {
        attemptTimeoutMs: ROOM_CHECK_TIMEOUT_MS,
        maxAttempts: 1,
        onExhausted: () => {
          cancelLookup = null;
          if (hasResult) timer = setTimeout(refreshWhenVisible, 15000);
          else setCheck(previous => ({
            ...(previous?.identity === session.identity ? previous : { identity: session.identity, room: null, hosting: false }),
            status: 'failed',
          }));
        },
      });
    }

    function refreshWhenVisible() {
      if (document.visibilityState === 'visible') refresh();
    }

    function restartWhenVisible() {
      if (document.visibilityState !== 'visible') return;
      // A phone often drops the connection while the page is in the background.
      cancelLookup?.();
      cancelLookup = null;
      refresh();
    }

    refresh();
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', restartWhenVisible);
    return () => {
      cancelLookup?.();
      recordHostConflict.current = null;
      clearTimeout(timer);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', restartWhenVisible);
    };
  }, [identity, displayName, attempt, account?.access_token, startingBots]);

  // Ping the backend on landing so a spun-down Render instance starts waking
  // before the first real request, and tell the player if it is slow.
  useEffect(() => {
    let cancelled = false;
    const slowTimer = setTimeout(() => {
      if (!cancelled) setIsWakingServer(true);
    }, WAKE_NOTICE_DELAY_MS);

    fetch(`${HTTP_API_URL}/health`)
      .catch(() => {})
      .finally(() => {
        clearTimeout(slowTimer);
        if (!cancelled) setIsWakingServer(false);
      });

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, []);

  async function _createPrivateRoom() {
    if (!ready && !(await requireReady())) return;
    const named = account || !needsGuestName(guestSession) ? identity : undefined;
    const hostIdentity = named ?? (await ensureGuestName())?.sessionId;
    if (hostIdentity) setPickerIdentity(hostIdentity);
  }

  async function _botGameGuest() {
    const saved = guestSession ?? loadGuestSession();
    if (loadSafetyAnswer()?.ageGroup !== '13_to_17') return saved ?? setGuestName(t('home.guest'), true);
    return saved?.appMade ? saved : setGuestName((await getSuggestedNames())[0], true, true);
  }

  async function _playWithBots() {
    if (startingBots) return;
    if (current?.hosting) {
      if (hostedLobby) router.push(roomPath(hostedLobby));
      else if (returning) router.push(returning.destination === 'game' ? gamePath(returning.code) : roomPath(returning.code));
      else setBotError(() => t('home.youAlreadyHostAnActiveRoom'));
      return;
    }
    if (returning && !window.confirm(t('home.startABotGameAndLeaveYour'))) return;
    const pressed = document.activeElement as HTMLElement | null;
    setStartingBots(true);
    setBotError(null);
    if (!ready && !(await requireReady())) {
      // The closed form could not give the focus back to a button that was still off.
      flushSync(() => setStartingBots(false));
      pressed?.focus({ preventScroll: true });
      return;
    }
    try {
      const guest = account ? null : await _botGameGuest();
      const room = await guard(() => createPrivateLobby(6, accountName ?? guest!.displayName, {
        bearerToken: account?.access_token,
        recoveryKey: guest?.sessionId ?? null,
        startWithBots: true,
        botDifficulty: 'hard',
      }));
      if (room) router.push(roomPath(room.code));
      else setStartingBots(false);
    } catch (error) {
      setBotError(() => playerError(error, 'home.botStartFailed'));
      setStartingBots(false);
    }
  }

  async function _joinPrivateRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const origin = isAndroidBuild() ? undefined : window.location.origin;
    const join = parseRoomJoinInput(roomInput, origin);
    if (!join) {
      setInvalidRoomInput(true);
      return;
    }
    const { code, shared } = join;
    if (returning && returning.code !== code && !window.confirm(t('home.joinAnotherRoomAndLeaveYourCurrent'))) return;
    // Until the room check is done, the code can be the player's running game. The room page asks then.
    if (!ready && !checking && !checkFailed && returning?.code !== code && !(await requireReady())) return;
    const lobby = roomPath(code);
    router.push(returning?.code === code && returning.destination === 'game' ? gamePath(code) : shared ? markSharedInvite(lobby) : lobby);
  }

  function _retryRoomCheck() {
    setCheck(previous => previous && { ...previous, status: 'checking' });
    setAttempt(value => value + 1);
  }

  const roomActions = (
    <>
      {returning && (
        <button
          type="button"
          onClick={() => router.push(returning.destination === 'game' ? gamePath(returning.code) : roomPath(returning.code))}
          className="rounded-xl bg-copper px-6 py-4 text-lg font-bold text-felt hover:bg-copper-hover"
        >
          {returning.destination === 'game'
            ? t(isCreateRoomOpen ? 'home.resumeGame' : 'home.returnGame', { code: returning.code })
            : t('home.returnRoom', { code: returning.code })}
        </button>
      )}
      {hostedLobby && (
        <button
          type="button"
          onClick={() => {
            if (window.confirm(t('home.returnToYourHostedLobbyAndLeave'))) router.push(roomPath(hostedLobby));
          }}
          className="rounded-xl border border-sage px-6 py-3 font-semibold text-paper hover:bg-felt-hover"
        >
          {t('home.returnHostedLobby', { code: hostedLobby })}
        </button>
      )}
      {checkFailed && (
        <button type="button" onClick={_retryRoomCheck} className="rounded-xl border border-amber-600 p-3 text-amber-200">
          {t('home.couldnTCheckYourRoomRetry')}
        </button>
      )}
      {current?.hosting && !returning && <p role="status" className="text-amber-200">{t('home.youAlreadyHostAnActiveRoom')}</p>}
    </>
  );

  return (
    <main className={styles.home} id="play">
      <nav className={styles.mast} aria-label={t('home.mainNavigation')}>
        <a href="#play" aria-label={t('home.literatiHome')} className={styles.brand}>
          <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><use href="/icons/high-diamond.svg#diamond" /></svg>
          {t('home.literati')}
        </a>
        <div className={styles.mastActions}>
          {isPublicHome && <PlayOnPhone />}
          <HomeRewards />
          <ProfilePanel
            guestName={mounted && !accountLoading && !account && hasName ? guestSession?.displayName : undefined}
            changeDisabled={checking || checkFailed}
            onChangeName={openModal}
          />
        </div>
      </nav>
      <section className={isPublicHome ? `${styles.hero} ${styles.webHero}` : styles.hero}>
        <div className={styles.intro}>
          <h1>{isPublicHome ? t('home.heading') : t('home.literature')}</h1>
          {isPublicHome ? (
            <p className={styles.description}>{t('home.description')}</p>
          ) : (
            <p className={styles.tagline}><Translate i18nKey="home.tagline" components={{ break: <br />, emphasis: <em /> }} /></p>
          )}
          {/* Action buttons */}
          <div className={styles.actions}>
            {!isCreateRoomOpen && roomActions}
            {!current?.hosting && <div className={styles.choices}>
              <button
                disabled={accountLoading || startingBots}
                onClick={_createPrivateRoom}
                className={styles.play}
              >
                <span className="flex flex-col items-start leading-tight">
                  <span>{t('home.playNow')}</span>
                  {!isPublicHome && <span className="text-xs font-medium mt-1">
                    {t('home.playWithFriendsOrBotsInA')}
                  </span>}
                </span>
              </button>
              <button type="button" disabled={botsDisabled} onClick={_playWithBots} className={styles.bots}>
                {t(startingBots ? 'home.startingYourGame' : 'home.playWithBots')}
              </button>
            </div>}
            {botError && <p role="alert" className="text-sm text-rose-200">{botError}</p>}
            <form
              onSubmit={_joinPrivateRoom}
              className="rounded-xl border border-emerald-800/70 bg-emerald-950/40 p-3 text-left sm:p-4"
            >
              <label htmlFor="room-join-input" className="mb-2 block text-sm font-semibold text-emerald-100">
                {t('home.joinByCode')}
              </label>
              <div className="flex gap-2">
                <input
                  id="room-join-input"
                  value={roomInput}
                  onChange={(event) => {
                    setRoomInput(event.target.value);
                    setInvalidRoomInput(false);
                  }}
                  placeholder={t('home.roomCodeOrInviteLink')}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={invalidRoomInput}
                  aria-describedby={invalidRoomInput ? 'room-join-error' : undefined}
                  className="w-0 flex-1 rounded-lg border border-slate-600 bg-slate-950 px-3 py-2.5 text-white placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-emerald-300"
                />
                <button
                  disabled={accountLoading || startingBots || checking || checkFailed}
                  type="submit"
                  className="shrink-0 rounded-lg border border-sage bg-transparent px-3 py-2.5 text-sm font-semibold text-paper hover:bg-felt-hover"
                >
                  {t('home.joinRoom')}
                </button>
              </div>
              {invalidRoomInput && (
                <p id="room-join-error" role="alert" className="mt-2 text-sm text-rose-200">
                  {t('home.enterA6CharacterRoomCodeOr')}
                </p>
              )}
            </form>
          </div>

          {isWakingServer && (
            <p
              role="status"
              className="flex items-center gap-2 rounded-full border border-amber-700/50 bg-amber-900/30 px-4 py-2 text-sm text-amber-200"
            >
              <CardFan compact />
              {t('home.wakingUpTheTableThisCanTake')}
            </p>
          )}
          <a className={styles.read} href="#lesson-1"><span aria-hidden="true">↓</span>  {t('home.scrollToLearnTheGame')}</a>
        </div>
        <div className={styles.cover} aria-hidden="true">
          <div className={styles.fan}>
            <div><GuideCard rank={13} suit="s" /></div>
            <div><GuideCard rank={12} suit="h" /></div>
            <div><GuideCard rank={1} /></div>
          </div>
        </div>
      </section>
      <TableGuide
        onPlay={_playWithBots}
        playLabel={startingBots ? <span className="inline-flex items-center gap-2"><CardFan compact />{t('home.startingYourGame')}</span> : current?.hosting ? t('home.returnToYourRoom') : t('home.playWithBots')}
        playDisabled={botsDisabled}
        playError={botError ?? ''}
      />

      {/* Create Room modal — shown after guest name is confirmed */}
      {mounted && displayName && (
        <CreateRoomModal
          open={isCreateRoomOpen}
          displayName={displayName}
          canCreate={Boolean(current && !current.status && !current.hosting)}
          confirmLeaveSeat={Boolean(returning)}
          onHostConflict={(room) => identity && recordHostConflict.current?.(identity, room)}
          onClose={() => setPickerIdentity(null)}
        >
          {checking && <p role="status">{t('home.checkingYourRoom')}</p>}
          {roomActions}
        </CreateRoomModal>
      )}
    </main>
  );
}

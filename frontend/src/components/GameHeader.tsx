'use client';
import { t } from '@/lib/i18n';

import Translate from '@/components/Translate';
import VoiceTimeRing from '@/components/VoiceTimeRing';
import { useVoice } from '@/contexts/VoiceContext';

import { useEffect, useId, useRef, useState } from 'react';
import type { GameWsStatus } from '@/hooks/useGameSocket';
import { DEFAULT_BOT_DELAY_MS, MAX_BOT_DELAY_MS, MIN_BOT_DELAY_MS, TIEBREAKER_HALF_SUIT, type PublicGameState } from '@/types/game';
import VolumeSlider from './VolumeSlider';
import LanguageControl from './LanguageControl';
import GuestVoiceSignIn from './GuestVoiceSignIn';
import TutorialIntro from './TutorialIntro';

interface GameHeaderProps {
  gameState: PublicGameState | null;
  myTeamId: 1 | 2 | null;
  wsStatus: GameWsStatus;
  onGoHome: () => void;
  onBotSpeed: (delayMs: number) => void;
  onAbandon: () => void;
  onOpenPlayers: () => void;
  abandonPending: boolean;
  error: string | null;
  hostName?: string;
  guestVoiceSeat: boolean;
  voiceToken: string | null;
}

function _clinched({ scores, declaredSuits }: PublicGameState) {
  const left = 8 - declaredSuits.length;
  if (!left) return null;
  const highDiamonds = declaredSuits.find(suit => suit.halfSuitId === TIEBREAKER_HALF_SUIT)?.teamId;
  for (const [team, own, other] of [[1, scores.team1, scores.team2], [2, scores.team2, scores.team1]] as const) {
    const best = other + left;
    if (own > best || (own === best && highDiamonds === team)) return { team, left };
  }
  return null;
}

export function TableScore({ scores, myTeamId, tiebreakerWinner }: {
  scores?: PublicGameState['scores'];
  myTeamId: 1 | 2 | null;
  tiebreakerWinner?: PublicGameState['tiebreakerWinner'];
}) {
  const visible = myTeamId ? scores : undefined;
  const ours = myTeamId === 2 ? visible?.team2 : visible?.team1;
  const theirs = myTeamId === 2 ? visible?.team1 : visible?.team2;
  const tied = ours === 4 && theirs === 4 && tiebreakerWinner;
  const mark = <span className="score-tiebreak" role="img" aria-label={t('results.tiebreaker')} title={t('results.tiebreaker')}>♦</span>;
  return (
    <div className="header-score" role="status" aria-label={t('game.GameHeader.score')} data-testid="game-score" data-team={myTeamId}>
      <span>{t('game.GameHeader.us')}</span> <strong>{ours ?? '–'}</strong>{tied && tiebreakerWinner === myTeamId && mark}
      <span className="score-divider" aria-hidden="true">·</span>
      {tied && tiebreakerWinner !== myTeamId && mark}<strong>{theirs ?? '–'}</strong> <span>{t('game.GameHeader.them')}</span>
    </div>
  );
}

function VoiceButtons({ voice, token }: { voice: ReturnType<typeof useVoice>; token: string }) {
  const balanceId = useId();
  const inCall = voice.isJoined || voice.isLeaving;
  const micLabel = t(voice.isMicOn ? 'voice.mute' : 'voice.unmute');
  const joinLabel = t(voice.isJoining ? 'voice.joining' : 'voice.join');
  return (
    <div className="header-voice-actions">
      {inCall ? (
        <button type="button" className="header-button voice-button" disabled={voice.isLeaving}
          title={micLabel} aria-label={micLabel} onClick={voice.toggleMic}>
          <span className="voice-mic" data-muted={!voice.isMicOn} aria-hidden="true">🎙️</span>
        </button>
      ) : (
        <button type="button" className="header-button voice-button" disabled={voice.isJoining}
          aria-busy={voice.isJoining} aria-describedby={voice.isJoining ? undefined : balanceId} title={joinLabel} aria-label={joinLabel} onClick={voice.joinVoice}>
          <svg aria-hidden="true" viewBox="0 0 32 32">
            <path fill="#65e676" d="M7.4 3.9c.9-.6 1.9-.4 2.4.5l3.4 5.4c.5.8.4 1.6-.3 2.2l-2.4 2.2a19.5 19.5 0 0 0 7.5 7.5l2.2-2.5c.6-.6 1.4-.8 2.2-.3l5.3 3.5c.9.5 1.1 1.5.6 2.4l-1.5 2.5c-.8 1.3-2.2 1.8-3.9 1.4C13 26.4 5.4 18.4 3.5 8.9c-.3-1.5.2-2.7 1.4-3.4z" />
            <path fill="none" stroke="#86f598" strokeWidth="2.4" strokeLinecap="round" d="M19.6 8.5l.5-3.2m3.8 5.3 2.7-2.8m-.7 7 3.1-.5" />
          </svg>
        </button>
      )}
      {(inCall || voice.isJoining) && (
        <button type="button" className="header-button voice-button" disabled={voice.isLeaving}
          aria-describedby={balanceId} title={t('voice.leave')} aria-label={t('voice.leave')} onClick={voice.leaveVoice}>
          <svg aria-hidden="true" viewBox="0 0 32 32">
            <circle cx="16" cy="16" r="15" fill="#ed4545" />
            <path fill="#fff" d="M4.7 18.3c0-4.4 5.2-7 11.3-7s11.3 2.6 11.3 7v1.1c0 .7-.6 1.2-1.3 1.1l-4.3-.7c-.6-.1-1-.6-1-1.2v-2c-2.4-1.3-7-1.3-9.4 0v2c0 .6-.4 1.1-1 1.2l-4.3.7c-.7.1-1.3-.4-1.3-1.1z" />
          </svg>
        </button>
      )}
      <VoiceTimeRing key={token} token={token} connected={voice.isJoined} descriptionId={balanceId} />
    </div>
  );
}

export default function GameHeader({
  gameState, myTeamId, wsStatus, onGoHome, onBotSpeed, guestVoiceSeat, voiceToken,
  onAbandon, onOpenPlayers, abandonPending, error, hostName,
}: GameHeaderProps) {
  const voice = useVoice();
  const [panel, setPanel] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const rules = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const connected = wsStatus === 'connected';
  const status = t('game.connection.' + wsStatus);
  const delay = gameState?.botDelayMs ?? DEFAULT_BOT_DELAY_MS;
  const clinched = gameState?.status === 'active' && myTeamId ? _clinched(gameState) : null;
  function closePanel() {
    setPanel(false);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (!panel) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setPanel(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') closePanel();
    }
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [panel]);

  return (
    <header className="player-header">
      <button type="button" onClick={onGoHome} aria-label={t('game.GameHeader.home')} className="header-button">←</button>
      <TableScore scores={gameState?.scores} myTeamId={myTeamId} tiebreakerWinner={gameState?.tiebreakerWinner} />
      <div className="header-actions">
        {guestVoiceSeat && <GuestVoiceSignIn />}
        {voice.canJoin && voiceToken && <VoiceButtons voice={voice} token={voiceToken} />}
        <div className="header-menu" ref={menu} onBlur={(event) => {
          if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setPanel(false);
        }}>
          <button type="button" ref={trigger} className="header-button"
            aria-label={connected ? t('game.labels.gameMenu') : t('game.menuStatus', { status: status.toLowerCase() })}
            aria-expanded={panel} aria-controls={panel ? 'game-header-panel' : undefined}
            data-testid="game-menu-toggle" onClick={() => setPanel(!panel)}>
            <span aria-hidden="true" className="menu-ellipsis">•••</span>
            {!connected && <span aria-hidden="true" className="menu-connection-dot" />}
          </button>
          {panel && (
            <div id="game-header-panel" className="header-panel" role="group" aria-label={t('game.GameHeader.gameControls')}>
              {hostName && <div className="header-menu-row">{t('lobby.host')} <span className="menu-value">{hostName}</span></div>}
              <button type="button" className="header-menu-row" aria-haspopup="dialog"
                onClick={() => { closePanel(); onOpenPlayers(); }}>
                {t('safety.players.title')}
              </button>
              <button type="button" className="header-menu-row" aria-haspopup="dialog"
                onClick={() => { closePanel(); setRulesOpen(true); rules.current?.showModal(); }}>
                {t('game.GameHeader.howToPlay')}
              </button>
              <LanguageControl />
              <VolumeSlider className="header-slider header-volume" />
              {gameState?.botDifficulty && (
                <div className="header-menu-row">
                  {t('lobby.botDifficulty')} <span className="menu-value">{t(`lobby.botLevels.${gameState.botDifficulty}`)}</span>
                </div>
              )}
              <label className="header-slider">
                <span><Translate i18nKey="game.botSpeed" values={{ count: delay / 1000 }} components={{ value: <span className="menu-value" data-testid="bot-speed-value" /> }} /></span>
                <input type="range" min={MIN_BOT_DELAY_MS} max={MAX_BOT_DELAY_MS} step={1000} value={delay}
                  onChange={(event) => onBotSpeed(Number(event.target.value))} disabled={!connected}
                  aria-label={t('game.GameHeader.botSpeed')} data-testid="bot-speed-slider" />
              </label>
              {gameState?.status === 'active' && myTeamId && (
                <button type="button" className="header-menu-row" aria-haspopup="dialog" disabled={!connected}
                  onClick={() => { closePanel(); dialog.current?.showModal(); }}>
                  {t('game.GameHeader.abandon')}
                </button>
              )}
              {!connected && (
                <div className="header-connection" data-testid="ws-status-indicator">
                  <span className="offline-dot" aria-hidden="true" />
                  {status}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <dialog ref={dialog} role="alertdialog" aria-labelledby="abandon-game-title" aria-describedby="abandon-game-warning"
        className="voice-signin-dialog" onClose={() => trigger.current?.focus()}
        onCancel={event => { if (abandonPending) event.preventDefault(); }}>
        <h2 id="abandon-game-title">{t('game.GameHeader.abandonTitle')}</h2>
        <p id="abandon-game-warning">{t('game.GameHeader.abandonWarning')}</p>
        {!connected && <p role="status">{status}</p>}
        {error && <p role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <button autoFocus type="button" className="rounded-lg px-3 py-2 hover:bg-slate-700" disabled={abandonPending}
            onClick={() => dialog.current?.close()}>{t('voice.keepPlaying')}</button>
          <button type="button" className="rounded-lg bg-red-800 px-3 py-2 font-semibold text-white disabled:opacity-50"
            aria-busy={abandonPending} disabled={abandonPending || !connected} onClick={onAbandon}>{t('game.GameHeader.abandon')}</button>
        </div>
      </dialog>
      <dialog ref={rules} aria-labelledby="intro-title"
        className="m-auto max-h-dvh w-full max-w-lg overscroll-contain bg-transparent p-4 backdrop:bg-[#040e17b8]"
        onClose={() => { setRulesOpen(false); trigger.current?.focus(); }}>
        {rulesOpen && <TutorialIntro doneLabel={t('voice.keepPlaying')} onDone={() => rules.current?.close()} onExit={() => rules.current?.close()} />}
      </dialog>
      {voice.canJoin && voice.error && <p className="header-voice-error" role="alert">{voice.error}</p>}
      {clinched && (
        <p className="header-clinch" role="status" data-testid="clinch-notice">
          {t(clinched.team === myTeamId ? 'game.GameHeader.clinchedUs' : 'game.GameHeader.clinchedThem', { count: clinched.left })}
        </p>
      )}
    </header>
  );
}

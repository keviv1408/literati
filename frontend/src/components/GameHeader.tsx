'use client';
import { t } from '@/lib/i18n';

import Translate from '@/components/Translate';

import { useEffect, useRef, useState } from 'react';
import type { GameWsStatus } from '@/hooks/useGameSocket';
import { DEFAULT_BOT_DELAY_MS, MAX_BOT_DELAY_MS, MIN_BOT_DELAY_MS, type PublicGameState } from '@/types/game';
import MuteToggle from './MuteToggle';
import LanguageControl from './LanguageControl';

interface GameHeaderProps {
  gameState: PublicGameState | null;
  myTeamId: 1 | 2 | null;
  wsStatus: GameWsStatus;
  muted: boolean;
  onToggleMute: () => void;
  onGoHome: () => void;
  onBotSpeed: (delayMs: number) => void;
}

export function TableScore({ scores, myTeamId }: {
  scores?: PublicGameState['scores'];
  myTeamId: 1 | 2 | null;
}) {
  const visible = myTeamId ? scores : undefined;
  const ours = myTeamId === 2 ? visible?.team2 : visible?.team1;
  const theirs = myTeamId === 2 ? visible?.team1 : visible?.team2;
  return (
    <div className="header-score" role="status" aria-label={t('game.GameHeader.score')} data-testid="game-score" data-team={myTeamId}>
      <span>{t('game.GameHeader.us')}</span> <strong>{ours ?? '–'}</strong>
      <span className="score-divider" aria-hidden="true">·</span>
      <strong>{theirs ?? '–'}</strong> <span>{t('game.GameHeader.them')}</span>
    </div>
  );
}

export default function GameHeader({
  gameState, myTeamId, wsStatus, muted, onToggleMute, onGoHome, onBotSpeed,
}: GameHeaderProps) {
  const [panel, setPanel] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const connected = wsStatus === 'connected';
  const status = t('game.connection.' + wsStatus);
  const delay = gameState?.botDelayMs ?? DEFAULT_BOT_DELAY_MS;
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
      <TableScore scores={gameState?.scores} myTeamId={myTeamId} />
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
            <LanguageControl />
            <MuteToggle className="header-menu-row" muted={muted} onToggle={onToggleMute} />
            <label className="header-bot-speed">
              <span><Translate i18nKey="game.botSpeed" values={{ count: delay / 1000 }} components={{ value: <span className="menu-value" data-testid="bot-speed-value" /> }} /></span>
              <input type="range" min={MIN_BOT_DELAY_MS} max={MAX_BOT_DELAY_MS} step={1000} value={delay}
                onChange={(event) => onBotSpeed(Number(event.target.value))} disabled={!connected}
                aria-label={t('game.GameHeader.botSpeed')} data-testid="bot-speed-slider" />
            </label>
            {!connected && (
              <div className="header-connection" data-testid="ws-status-indicator">
                <span className="offline-dot" aria-hidden="true" />
                {status}
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

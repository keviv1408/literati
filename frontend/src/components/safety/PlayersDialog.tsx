'use client';

import { useId } from 'react';
import Avatar from '@/components/Avatar';
import { useSafety } from '@/contexts/SafetyContext';
import { useLanguage } from '@/hooks/useLanguage';
import { useSyncLines } from '@/hooks/useSyncLines';
import { t } from '@/lib/i18n';
import type { GamePlayer } from '@/types/game';
import ModalDialog from './ModalDialog';
import { BlockedTag, SafetyActions } from './SafetyActions';

// A bot also plays on for someone who left, and that seat keeps the person's own ID.
const _isPerson = (player: GamePlayer) => !player.playerId.startsWith('bot_');

/** Everyone else at the table, also the people who left. */
export default function PlayersDialog({ players, myPlayerId, roomCode, canMute = false, reconnecting = {}, onClose }: {
  players: readonly GamePlayer[];
  myPlayerId: string | null;
  roomCode: string;
  canMute?: boolean;
  /** People, by ID, who still have time to come back to their seat. */
  reconnecting?: Readonly<Record<string, unknown>>;
  onClose: () => void;
}) {
  useLanguage();
  // The page of a finished game has this list, but no table.
  useSyncLines(players);
  const id = useId();
  const others = players.filter(player => player.playerId !== myPlayerId && _isPerson(player));
  return (
    <ModalDialog labelledBy={id} onClose={onClose}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className="text-xl font-bold">{t('safety.players.title')}</h2>
        <button type="button" onClick={onClose}
          className="min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover">{t('safety.close')}</button>
      </div>
      {others.length === 0 ? <p className="text-paper-muted">{t('safety.players.none')}</p> : (
        <ul className="divide-y divide-sage/30">
          {others.map(player => (
            <PlayerRow key={player.playerId} player={player} roomCode={roomCode} canMute={canMute}
              left={player.isBot && !(player.playerId in reconnecting)} />
          ))}
        </ul>
      )}
    </ModalDialog>
  );
}

function PlayerRow({ player, roomCode, canMute, left }: { player: GamePlayer; roomCode: string; canMute: boolean; left: boolean }) {
  const { blocked, lastLineOf, openReport } = useSafety();
  const id = useId();
  const { playerId, displayName: name } = player;
  const isBlocked = blocked.has(playerId);
  const line = lastLineOf(playerId);
  return (
    <li aria-labelledby={id} className="space-y-3 py-4 last:pb-0">
      <div className="flex items-center gap-3">
        <span aria-hidden="true"><Avatar displayName={name} avatarId={player.avatarId} /></span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={id} className="font-semibold wrap-anywhere">{name}</h3>
          {isBlocked && <BlockedTag />}
          {left && <span className="text-sm text-paper-muted">{t('safety.players.left')}</span>}
        </div>
      </div>
      {line && (
        <div className="space-y-1 rounded-lg bg-felt-inset px-3 py-2 text-sm">
          {!isBlocked && <p className="wrap-anywhere"><q lang="en">{line.text}</q></p>}
          <button type="button" className="min-h-11 font-semibold text-gold underline underline-offset-4"
            aria-label={t('safety.report.lineFrom', { name })}
            onClick={() => openReport({ playerId, name, roomCode: line.roomCode ?? roomCode, lineId: line.lineId })}>
            {t('safety.report.line')}
          </button>
        </div>
      )}
      <SafetyActions target={{ playerId, name, roomCode }} canMute={canMute && !player.isGuest && !left} />
    </li>
  );
}

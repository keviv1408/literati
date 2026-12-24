import { useEffect } from 'react';
import { useSafety } from '@/contexts/SafetyContext';
import { customLineId, customLinesOf } from '@/lib/tableVoice';
import type { GamePlayer } from '@/types/game';

/** Tells the report form and the Players list which custom lines everyone at the table still has. */
export function useSyncLines(players: readonly GamePlayer[]) {
  const { blocked, syncLines } = useSafety();
  // A bot's seat and a blocked player come without lines, so only a person's own seat says that a line was removed.
  const own = players.filter(player => !player.isBot && !blocked.has(player.playerId));
  // As text, because the list is new with every card that moves.
  const lineIds = JSON.stringify(Object.fromEntries(own.map(player =>
    [player.playerId, customLinesOf(player).map(line => customLineId(line.audioUrl))])));
  useEffect(() => syncLines(JSON.parse(lineIds)), [lineIds, syncLines]);
}

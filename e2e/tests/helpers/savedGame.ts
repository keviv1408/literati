import { randomUUID } from 'node:crypto';
import { buildPersistedSnapshot, createGameState } from '../../../backend/src/game/gameState';
import { buildHalfSuitMap } from '../../../backend/src/game/halfSuits';

const SETS: Map<string, string[]> = buildHalfSuitMap('remove_7s');
export const LOW_SPADES = SETS.get('low_s')!;

/**
 * Saves a running game in which only Low Spades is open, and returns its room code. These people have the first seats,
 * and bots have the others. `hands` has the cards of each seat. The first player has the turn.
 */
export async function saveLastSet(
  people: { id: string; name: string; isGuest: boolean; isAdult: boolean }[],
  hands: string[][],
  host: { host_guest_id: string } | { host_user_id: string },
  send: (path: string, data: object) => Promise<unknown>,
): Promise<string> {
  const [roomId, generation] = [randomUUID(), randomUUID()];
  const roomCode = randomUUID().slice(0, 6).toUpperCase();
  const seats = Array.from({ length: 6 }, (_, seatIndex) => {
    const person = people[seatIndex];
    return {
      seatIndex, teamId: 1 + seatIndex % 2, avatarId: `avatar-${seatIndex + 1}`, playerId: person?.id ?? `bot_${randomUUID()}`,
      displayName: person?.name ?? `Bot ${seatIndex}`, isGuest: Boolean(person?.isGuest), isBot: !person,
      ...(person && { agreed: true, adult: person.isAdult }),
    };
  });
  const game = createGameState({ roomCode, roomId, generation, variant: 'remove_7s', playerCount: 6, seats });
  seats.forEach(({ playerId }, i) => game.hands.set(playerId, new Set(hands[i])));
  [...SETS.keys()].filter(set => set !== 'low_s').forEach((set, i) => {
    const teamId = 1 + i % 2;
    game.declaredSuits.set(set, { teamId, declaredBy: seats[teamId - 1].playerId });
    game.scores[`team${teamId}`]++;
  });
  await send('rooms', {
    id: roomId, code: roomCode, invite_code: roomCode, player_count: 6, card_removal_variant: 'remove_7s', status: 'starting',
    game_start_id: generation, ...host,
  });
  await send('rpc/save_game_update', {
    p_room_id: roomId, p_generation: generation, p_sequence: 0, p_write_id: randomUUID(), p_event: null,
    p_checkpoint: buildPersistedSnapshot(game), p_status: 'in_progress',
  });
  return roomCode;
}

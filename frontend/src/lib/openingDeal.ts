import type { Room } from '@/types/room';

export type GameRoom = Pick<Room, 'code' | 'player_count' | 'card_removal_variant' | 'status'>;

// A reload or a new tab must look up the room again.
let pendingRoom: GameRoom | null = null;

export function queueOpeningDeal({ code, player_count, card_removal_variant }: Omit<GameRoom, 'status'>) {
  pendingRoom = { code, player_count, card_removal_variant, status: 'in_progress' };
}

export function takeOpeningDeal(roomCode: string) {
  const room = pendingRoom;
  pendingRoom = null;
  return room?.code === roomCode ? room : null;
}

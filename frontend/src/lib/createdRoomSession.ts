export interface CreatedRoomSession {
  roomCode: string;
  sessionId: string;
  bearerToken: string;
  displayName: string;
  recoveryKey: string | null;
}

// A reload or a second lobby visit must use normal session recovery.
let pending: CreatedRoomSession | null = null;

export function rememberCreatedRoomSession(session: CreatedRoomSession) {
  pending = session;
}

export function takeCreatedRoomSession(roomCode: string) {
  const session = pending;
  pending = null;
  return session?.roomCode === roomCode ? session : null;
}

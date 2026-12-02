'use strict';

const { createGameState } = require('../game/gameState');
const { setGame, registerConnection, _clearAll } = require('../game/gameStore');
const { handleDeclareSelecting, _declarationSelections } = require('../game/gameSocketServer');
const { getPartialSelection, setPartialSelection } = require('../game/partialSelectionStore');
const { enableCompactUpdates } = require('../game/gameBroadcast');

const roomCode = 'DECPG1';
const seats = Array.from({ length: 6 }, (_, seatIndex) => ({
  seatIndex, playerId: `p${seatIndex + 1}`, displayName: `Seat ${seatIndex + 1}`,
  avatarId: null, teamId: 1 + seatIndex % 2, isBot: false, isGuest: true,
}));

afterEach(() => {
  _declarationSelections.clear();
  _clearAll();
});

test('every other seat receives only start and cancellation, including compact and legacy connections', () => {
  const gs = createGameState({ roomCode, roomId: 'room-1', variant: 'remove_7s', playerCount: 6, seats });
  setGame(roomCode, gs);
  const sockets = seats.map(({ playerId, seatIndex }) => {
    const ws = { readyState: 1, send: jest.fn() };
    if (seatIndex % 2) enableCompactUpdates(ws);
    registerConnection(roomCode, playerId, ws);
    return ws;
  });

  handleDeclareSelecting(roomCode, 'p2', 'low_d');
  handleDeclareSelecting(roomCode, 'p1', 'low_s');
  handleDeclareSelecting(roomCode, 'p1', 'high_h');
  handleDeclareSelecting(roomCode, 'p1', null);
  handleDeclareSelecting(roomCode, 'p1', null);

  expect(sockets[0].send).not.toHaveBeenCalled();
  for (const socket of sockets.slice(1)) {
    expect(socket.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
      { type: 'declaration_activity', declarerId: 'p1', active: true },
      { type: 'declaration_activity', declarerId: 'p1', active: false },
    ]);
  }
});

test('cancel clears a legacy declaration draft before timeout takeover', () => {
  const gs = createGameState({ roomCode, roomId: 'room-1', variant: 'remove_7s', playerCount: 6, seats });
  setGame(roomCode, gs);
  handleDeclareSelecting(roomCode, 'p1', 'low_s');
  setPartialSelection(roomCode, 'p1', { flow: 'declare', halfSuitId: 'low_s', assignment: { '1_s': 'p1' } });
  handleDeclareSelecting(roomCode, 'p1', null);
  expect(getPartialSelection(roomCode, 'p1')).toBeNull();
  expect(_declarationSelections.has(`${roomCode}:p1`)).toBe(false);
});

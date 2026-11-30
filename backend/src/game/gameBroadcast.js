'use strict';

const { isDeepStrictEqual } = require('node:util');
const { WebSocket } = require('ws');
const { getRoomConnections } = require('./gameStore');
const {
  getHand,
  serializeForPlayer,
  serializePlayers,
  serializePublicState,
  serializeSpectatorHands,
  serializeSpectatorMoveHistory,
} = require('./gameState');

const _compactViews = new WeakMap();
const _lastView = new WeakMap();
const _spectatorAccess = new WeakMap();
const _legacyTimerEvents = new Set([
  'timer_start', 'timer_tick', 'timer_threshold', 'bot_declaration_timer_tick', 'reconnect_tick',
]);

function enableCompactUpdates(ws) {
  _compactViews.set(ws, null);
}

function sendFrame(ws, frame) {
  if (ws?.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(frame);
  } catch (err) {
    console.error('[game-ws] send error:', err.message);
  }
}

function sendJson(ws, data) {
  if (ws?.readyState === WebSocket.OPEN) sendFrame(ws, JSON.stringify(data));
}

function broadcastToGame(roomCode, data, excludePlayerId, legacyOnly = _legacyTimerEvents.has(data.type)) {
  let frame;
  for (const [pid, ws] of getRoomConnections(roomCode)) {
    if (pid === excludePlayerId || (legacyOnly && _compactViews.has(ws))) continue;
    frame ??= JSON.stringify(data);
    sendFrame(ws, frame);
  }
}

function _initView(gs, ws, payload) {
  if (_compactViews.has(ws)) {
    const view = { state: payload.gameState, players: payload.players, historyLength: gs.moveHistory?.length ?? 0 };
    const previous = _lastView.get(gs);
    // Clients initialized between broadcasts may have seen different versions of the room.
    const shared = previous && isDeepStrictEqual(previous, view) ? previous : view;
    _compactViews.set(ws, shared);
    _lastView.set(gs, shared);
  }
  sendJson(ws, payload);
}

function sendGameInit(gs, playerId, ws) {
  _spectatorAccess.set(ws, false);
  _initView(gs, ws, serializeForPlayer(gs, playerId));
}

function sendSpectatorInit(gs, ws) {
  _spectatorAccess.set(ws, true);
  _initView(gs, ws, {
    type: 'spectator_init',
    roomCode: gs.roomCode,
    variant: gs.variant,
    playerCount: gs.playerCount,
    players: serializePlayers(gs),
    hands: serializeSpectatorHands(gs),
    moveHistory: serializeSpectatorMoveHistory(gs),
    gameState: serializePublicState(gs),
  });
}

function isSpectatorConnection(gs, pid, ws) {
  return _spectatorAccess.get(ws) ?? !gs.players.some(player => player.playerId === pid);
}

function _changedFields(previous, next) {
  const changes = {};
  for (const key of Object.keys(next)) {
    if (!isDeepStrictEqual(previous[key], next[key])) changes[key] = next[key];
  }
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(next, key)) changes[key] = null;
  }
  return changes;
}

function _publicDelta(previous, next) {
  const state = _changedFields(previous.state, next.state);
  const players = [];
  // Seats and their order are fixed until the next full deal.
  for (const [index, player] of next.players.entries()) {
    const changes = _changedFields(previous.players[index], player);
    if (Object.keys(changes).length) players.push({ playerId: player.playerId, ...changes });
  }
  if (!Object.keys(state).length && !players.length) return null;
  return JSON.stringify({
    type: 'game_delta',
    ...(Object.keys(state).length && { state }),
    ...(players.length && { players }),
  });
}

function _spectatorDelta(gs, changedHands, from) {
  const moveHistory = serializeSpectatorMoveHistory(gs, from);
  if (!moveHistory.length && !changedHands.size) return null;
  const hands = Object.fromEntries(Array.from(changedHands, id => [id, Array.from(getHand(gs, id))]));
  return JSON.stringify({
    type: 'spectator_delta',
    ...(changedHands.size && { hands }),
    ...(moveHistory.length && { moveHistory }),
  });
}

function broadcastStateUpdate(gs, changedHands = new Set(), singleLegacyFrame) {
  const connections = getRoomConnections(gs.roomCode);
  if (!connections.size) return;
  const next = {
    state: serializePublicState(gs),
    players: serializePlayers(gs),
    historyLength: gs.moveHistory?.length ?? 0,
  };
  const publicDeltas = new Map();
  const spectatorDeltas = new Map();
  let legacyState, legacyPlayers, legacySpectator;

  for (const [pid, ws] of connections) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const spectator = isSpectatorConnection(gs, pid, ws);
    const previous = _compactViews.get(ws);
    if (previous) {
      if (!publicDeltas.has(previous)) publicDeltas.set(previous, _publicDelta(previous, next));
      const frame = publicDeltas.get(previous);
      if (frame) sendFrame(ws, frame);
      if (spectator) {
        const from = previous.historyLength;
        if (!spectatorDeltas.has(from)) spectatorDeltas.set(from, _spectatorDelta(gs, changedHands, from));
        const privateFrame = spectatorDeltas.get(from);
        if (privateFrame) sendFrame(ws, privateFrame);
      }
      _compactViews.set(ws, next);
    } else {
      if (singleLegacyFrame !== 'game_players') {
        legacyState ??= JSON.stringify({ type: 'game_state', state: next.state });
        sendFrame(ws, legacyState);
      }
      if (singleLegacyFrame !== 'game_state') {
        legacyPlayers ??= JSON.stringify({ type: 'game_players', players: next.players });
        sendFrame(ws, legacyPlayers);
      }
      if (spectator && !singleLegacyFrame) {
        legacySpectator ??= JSON.stringify({
          type: 'spectator_hands',
          hands: serializeSpectatorHands(gs),
          moveHistory: serializeSpectatorMoveHistory(gs),
        });
        sendFrame(ws, legacySpectator);
      }
    }
    if (!spectator && changedHands.has(pid)) {
      sendJson(ws, { type: 'hand_update', hand: Array.from(getHand(gs, pid)) });
    }
  }
  _lastView.set(gs, next);
}

module.exports = {
  enableCompactUpdates, sendFrame, sendJson, broadcastToGame, broadcastStateUpdate,
  sendGameInit, sendSpectatorInit, isSpectatorConnection,
};

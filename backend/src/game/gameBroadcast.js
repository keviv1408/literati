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
const _combinedViews = new WeakSet();
const _lastView = new WeakMap();
const _spectatorAccess = new WeakMap();
const _legacyTimerEvents = new Set([
  'timer_start', 'timer_tick', 'timer_threshold', 'bot_declaration_timer_tick', 'reconnect_tick',
]);

function enableCompactUpdates(ws, version = 'delta-v1') {
  _compactViews.set(ws, null);
  if (version === 'delta-v2') _combinedViews.add(ws);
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
  return {
    type: 'game_delta',
    ...(Object.keys(state).length && { state }),
    ...(players.length && { players }),
  };
}

function _spectatorDelta(gs, changedHands, from, omitLastMove = false) {
  const moveHistory = serializeSpectatorMoveHistory(gs, from);
  if (omitLastMove) moveHistory.pop();
  if (!moveHistory.length && !changedHands.size) return null;
  const hands = Object.fromEntries(Array.from(changedHands, id => [id, Array.from(getHand(gs, id))]));
  return JSON.stringify({
    type: 'spectator_delta',
    ...(changedHands.size && { hands }),
    ...(moveHistory.length && { moveHistory }),
  });
}

function _combinedResult(delta, result, failure) {
  const { type, state = {}, players = [] } = delta ?? {};
  const remainingState = { ...state };
  for (const key of ['currentTurnPlayerId', 'lastMove', 'lastMoveDetails']) delete remainingState[key];
  const remainingPlayers = players.map(({ isCurrentTurn, ...player }) => player)
    .filter(player => Object.keys(player).length > 1);
  return {
    ...result,
    update: {
      ...(Object.keys(remainingState).length && { state: remainingState }),
      ...(remainingPlayers.length && { players: remainingPlayers }),
    },
    ...(failure && { failure: { wrongAssignmentDiffs: failure.wrongAssignmentDiffs, actualHolders: failure.actualHolders } }),
  };
}

function broadcastMoveResult(gs, result, changedHands, failure) {
  let resultFrame, failureFrame;
  for (const ws of getRoomConnections(gs.roomCode).values()) {
    if (_combinedViews.has(ws) && _compactViews.get(ws)) continue;
    resultFrame ??= JSON.stringify(result);
    sendFrame(ws, resultFrame);
    if (failure) {
      failureFrame ??= JSON.stringify(failure);
      sendFrame(ws, failureFrame);
    }
  }
  broadcastStateUpdate(gs, changedHands, undefined, { result, failure });
}

function broadcastStateUpdate(gs, changedHands = new Set(), singleLegacyFrame, move) {
  const connections = getRoomConnections(gs.roomCode);
  if (!connections.size) return;
  const next = {
    state: serializePublicState(gs),
    players: serializePlayers(gs),
    historyLength: gs.moveHistory?.length ?? 0,
  };
  const publicDeltas = new Map();
  const publicFrames = new Map();
  const combinedResults = new Map();
  const spectatorDeltas = new Map();
  let legacyState, legacyPlayers, legacySpectator;

  for (const [pid, ws] of connections) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const spectator = isSpectatorConnection(gs, pid, ws);
    const previous = _compactViews.get(ws);
    if (previous) {
      if (!publicDeltas.has(previous)) publicDeltas.set(previous, _publicDelta(previous, next));
      const delta = publicDeltas.get(previous);
      const combined = move && _combinedViews.has(ws);
      const appendMove = combined && previous.historyLength < next.historyLength;
      if (combined) {
        if (!combinedResults.has(previous)) {
          const result = _combinedResult(delta, move.result, move.failure);
          combinedResults.set(previous, {
            player: JSON.stringify(result),
            spectator: JSON.stringify(appendMove ? { ...result, moveTs: gs.moveHistory.at(-1).ts } : result),
          });
        }
        sendFrame(ws, combinedResults.get(previous)[spectator ? 'spectator' : 'player']);
      } else if (delta) {
        if (!publicFrames.has(previous)) publicFrames.set(previous, JSON.stringify(delta));
        sendFrame(ws, publicFrames.get(previous));
      }
      if (spectator) {
        const from = previous.historyLength;
        const key = `${from}:${Boolean(appendMove)}`;
        if (!spectatorDeltas.has(key)) spectatorDeltas.set(key, _spectatorDelta(gs, changedHands, from, appendMove));
        const privateFrame = spectatorDeltas.get(key);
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
  enableCompactUpdates, sendFrame, sendJson, broadcastToGame, broadcastStateUpdate, broadcastMoveResult,
  sendGameInit, sendSpectatorInit, isSpectatorConnection,
};

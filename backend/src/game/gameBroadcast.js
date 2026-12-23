'use strict';

const { isDeepStrictEqual } = require('node:util');
const { WebSocket } = require('ws');
const { getConnection, getRoomConnections } = require('./gameStore');
const {
  getHand,
  serializeForPlayer,
  serializePlayers,
  serializePublicState,
} = require('./gameState');
const { viewFor } = require('../safety/views');

// What each compact client has now. Its next delta must build on exactly this.
const _compactViews = new WeakMap();
// game → view key → what the clients with that key were sent last, so that they can share a delta.
const _lastView = new WeakMap();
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

/** Sends every player their own version of a frame. `buildFrame(view)` runs once for all who share a view. */
function broadcastToViews(gs, buildFrame, excludePlayerId) {
  const frames = new Map();
  for (const [pid, ws] of getRoomConnections(gs.roomCode)) {
    if (pid === excludePlayerId || ws.readyState !== WebSocket.OPEN) continue;
    const view = viewFor(pid, gs.players);
    if (!frames.has(view.key)) frames.set(view.key, JSON.stringify(buildFrame(view)));
    sendFrame(ws, frames.get(view.key));
  }
}

function _lastViewsOf(gs) {
  if (!_lastView.has(gs)) _lastView.set(gs, new Map());
  return _lastView.get(gs);
}

function sendGameInit(gs, playerId, ws) {
  const payload = serializeForPlayer(gs, playerId);
  if (_compactViews.has(ws)) {
    const { key } = viewFor(playerId, gs.players);
    const lastViews = _lastViewsOf(gs);
    const sent = { state: payload.gameState, players: payload.players };
    const previous = lastViews.get(key);
    // Clients initialized between broadcasts may have seen different versions of the room.
    const shared = previous && isDeepStrictEqual(previous, sent) ? previous : sent;
    _compactViews.set(ws, shared);
    lastViews.set(key, shared);
  }
  sendJson(ws, payload);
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

function _legacyFrames(next, singleLegacyFrame) {
  return [
    singleLegacyFrame !== 'game_players' && JSON.stringify({ type: 'game_state', state: next.state }),
    singleLegacyFrame !== 'game_state' && JSON.stringify({ type: 'game_players', players: next.players }),
  ].filter(Boolean);
}

function _tableFor(gs, view) {
  return { state: serializePublicState(gs, view), players: serializePlayers(gs, view) };
}

function broadcastStateUpdate(gs, changedHands = new Set(), singleLegacyFrame) {
  const updates = new Map();

  for (const [pid, ws] of getRoomConnections(gs.roomCode)) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (!gs.players.some(player => player.playerId === pid)) continue;
    const view = viewFor(pid, gs.players);
    if (!updates.has(view.key)) {
      updates.set(view.key, { next: _tableFor(gs, view), deltas: new Map(), legacyFrames: null });
    }
    const update = updates.get(view.key);
    const previous = _compactViews.get(ws);
    if (previous) {
      if (!update.deltas.has(previous)) update.deltas.set(previous, _publicDelta(previous, update.next));
      const frame = update.deltas.get(previous);
      if (frame) sendFrame(ws, frame);
      _compactViews.set(ws, update.next);
    } else {
      update.legacyFrames ??= _legacyFrames(update.next, singleLegacyFrame);
      for (const frame of update.legacyFrames) sendFrame(ws, frame);
    }
    if (changedHands.has(pid)) {
      sendJson(ws, { type: 'hand_update', hand: Array.from(getHand(gs, pid)) });
    }
  }
  if (updates.size) _lastView.set(gs, new Map(Array.from(updates, ([key, { next }]) => [key, next])));
}

/** Sends one player the table again, after a change that only they see. */
function sendStateUpdate(gs, playerId) {
  const ws = getConnection(gs.roomCode, playerId);
  if (ws?.readyState !== WebSocket.OPEN) return;
  const next = _tableFor(gs, viewFor(playerId, gs.players));
  const previous = _compactViews.get(ws);
  const frames = previous ? [_publicDelta(previous, next)].filter(Boolean) : _legacyFrames(next);
  for (const frame of frames) sendFrame(ws, frame);
  if (previous) _compactViews.set(ws, next);
}

module.exports = {
  enableCompactUpdates, sendFrame, sendJson, broadcastToGame, broadcastToViews, broadcastStateUpdate,
  sendStateUpdate, sendGameInit,
};

'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { saveGameUpdate } = require('./gameSaveTransport');

const GAME_SNAPSHOT_FIELDS = 'game_state,game_generation,game_sequence,checkpoint_sequence,game_updates(sequence,event)';
const CHECKPOINT_INTERVAL = 32;
const _journals = new WeakMap();

function _copyJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function _isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _diff(previous, next, path, changes) {
  if (isDeepStrictEqual(previous, next)) return;
  const sameSeats = path.length === 1 && path[0] === 'players' && previous?.length === next?.length;
  if ((_isRecord(previous) && _isRecord(next)) || sameSeats) {
    for (const key of Object.keys(previous)) {
      if (!Object.hasOwn(next, key)) changes.push([[...path, key]]);
    }
    for (const [key, value] of Object.entries(next)) {
      _diff(Object.hasOwn(previous, key) ? previous[key] : undefined, value, [...path, key], changes);
    }
  } else {
    changes.push([path, next]);
  }
}

function _applyEvent(snapshot, event) {
  for (const [path, ...replacement] of event.changes) {
    let parent = snapshot;
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(parent, key)) throw new Error('Invalid game update path');
      parent = parent[key];
    }
    const key = path.at(-1);
    if (replacement.length) {
      Object.defineProperty(parent, key, {
        value: structuredClone(replacement[0]), writable: true, enumerable: true, configurable: true,
      });
    } else {
      delete parent[key];
    }
  }
  if (event.moves) snapshot.moveHistory.push(...event.moves);
}

function readGameSnapshot(room) {
  if (!room.game_state) return null;
  if (!room.game_generation) {
    return room.status === 'abandoned' ? { ...room.game_state, status: 'abandoned' } : room.game_state;
  }
  const snapshot = structuredClone(room.game_state);
  let sequence = room.checkpoint_sequence;
  for (const update of [...room.game_updates].sort((a, b) => a.sequence - b.sequence)) {
    if (update.sequence !== sequence + 1) throw new Error('Missing game update during recovery');
    _applyEvent(snapshot, update.event);
    sequence = update.sequence;
  }
  if (sequence !== room.game_sequence) throw new Error('Incomplete game recovery');
  if (room.status === 'abandoned') snapshot.status = 'abandoned';
  snapshot.gameCursor = { generation: room.game_generation, sequence };
  return snapshot;
}

async function checkpointRecoveredGame(db, roomId, snapshot) {
  const { gameCursor, ...checkpoint } = snapshot;
  const generation = gameCursor?.generation ?? roomId;
  const sequence = (gameCursor?.sequence ?? 0) + 1;
  // Claim the next sequence before serving hands: a delayed pre-restart write must win or be rejected.
  await saveGameUpdate(db, {
    p_room_id: roomId, p_generation: generation, p_sequence: sequence, p_write_id: randomUUID(),
    p_event: null, p_checkpoint: checkpoint, p_status: 'in_progress',
  });
  return { ...checkpoint, gameCursor: { generation, sequence } };
}

function startGameJournal(gs, generation) {
  _journals.set(gs, {
    generation, sequence: -1, fields: null, historyLength: 0, pending: [], tail: Promise.resolve(),
  });
}

function resumeGameJournal(gs, cursor, snapshot) {
  const { moveHistory, ...fields } = snapshot;
  startGameJournal(gs, cursor?.generation ?? gs.roomId);
  Object.assign(_journals.get(gs), {
    sequence: cursor?.sequence ?? 0,
    fields: _copyJson(fields),
    historyLength: moveHistory.length,
    legacy: !cursor,
  });
}

function _captureWrite(journal, gs, snapshot) {
  const { moveHistory, ...state } = snapshot;
  const fields = _copyJson(state);
  const history = moveHistory ?? [];
  if (history.length < journal.historyLength) throw new Error('Cannot discard saved game history');
  const changes = [];
  if (journal.fields) _diff(journal.fields, fields, [], changes);
  const moves = history.slice(journal.historyLength);
  if (journal.fields && !changes.length && !moves.length) return;

  const sequence = journal.sequence + 1;
  // The room's host columns change atomically with the checkpoint that transfers the seat.
  const hostChanged = journal.fields && journal.fields.hostPlayerId !== fields.hostPlayerId;
  const checkpoint = journal.legacy || hostChanged || sequence % CHECKPOINT_INTERVAL === 0 || fields.status !== 'active';
  const event = { changes };
  if (moves.length) event.moves = _copyJson(moves);
  journal.pending.push({
    p_room_id: gs.roomId, p_generation: journal.generation, p_sequence: sequence, p_write_id: randomUUID(),
    p_event: checkpoint ? null : event,
    p_checkpoint: checkpoint ? { ...fields, moveHistory: _copyJson(history) } : null,
    p_status: fields.status === 'active' ? 'in_progress' : fields.status,
  });
  journal.sequence = sequence;
  journal.fields = fields;
  journal.historyLength = history.length;
  journal.legacy = false;
}

async function saveGameSnapshot(gs, db, snapshot) {
  const journal = _journals.get(gs);
  if (!journal) throw new Error('Game was neither created nor restored');
  _captureWrite(journal, gs, snapshot);
  const through = journal.sequence;
  const write = journal.tail.then(async () => {
    // A lost response retries the same write ID before any dependent change.
    while (journal.pending.length && journal.pending[0].p_sequence <= through) {
      const update = journal.pending[0];
      await saveGameUpdate(db, update);
      journal.pending.shift();
    }
  });
  journal.tail = write.catch(() => {});
  return write;
}

function gameGeneration(gs) { return _journals.get(gs)?.generation; }

module.exports = { checkpointRecoveredGame, gameGeneration, GAME_SNAPSHOT_FIELDS, readGameSnapshot, startGameJournal, resumeGameJournal, saveGameSnapshot };

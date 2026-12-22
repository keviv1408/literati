'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { DatabaseError, Pool } = require('pg');
const { performance } = require('node:perf_hooks');

const GAME_SAVE_TIMEOUT_MS = 10_000;
// The slowest save on record took under 2 seconds.
const FIRST_TRY_TIMEOUT_MS = 3_000;
// A NULL room ID can never match the room locked by save_game_update.
const WRITER_PROBE = Object.freeze({
  p_room_id: null,
  p_generation: '00000000-0000-4000-8000-000000000001',
  p_sequence: 1,
  p_write_id: '00000000-0000-4000-8000-000000000002',
  p_event: {},
  p_checkpoint: null,
  p_status: 'in_progress',
});
// PostgreSQL checks write privileges and read-only mode even when these statements match no rows.
const PROBE_WRITE_GRANTS = `with append_event as (
  insert into public.game_updates (room_id, sequence, event)
  select $1::uuid, $3::integer, $5::jsonb where false
), clear_events as (
  delete from public.game_updates where false
), checkpoint as (
  update public.rooms set status = $7::public.room_status, game_state = $6::jsonb,
    game_generation = $2::uuid, game_start_id = null, game_sequence = $3::integer,
    checkpoint_sequence = $3::integer, game_write_id = $4::uuid where false
)`;
let pool;
let retryPool;
let _silentAt = 0;
const _saves = new Set();
const _answeredAt = new WeakMap();

function _logConnectionError(error) {
  console.warn('[game-save] Postgres connection closed', { code: error.code });
}

function _noteAnswer(client) {
  _answeredAt.set(client, performance.now());
}

function _createPool(size) {
  let url;
  try {
    url = new URL(process.env.GAME_SAVE_DATABASE_URL);
  } catch {
    throw new Error('Invalid GAME_SAVE_DATABASE_URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !/^literati_game_writer(?:\.[a-z0-9]+)?$/.test(url.username) ||
      !url.password || url.search || url.hash) {
    throw new Error('Expected a game writer Postgres URL without connection options');
  }
  const created = new Pool({
    ...size,
    connectionString: url.href,
    ssl: {
      rejectUnauthorized: true,
      ca: url.hostname.endsWith('.pooler.supabase.com')
        ? readFileSync(path.join(__dirname, '../db/prod-ca-2021.crt'), 'utf8') : undefined,
    },
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
    connectionTimeoutMillis: GAME_SAVE_TIMEOUT_MS,
    idleTimeoutMillis: 60_000,
    allowExitOnIdle: true,
    application_name: 'literati-game-save',
  });
  created.on('error', _logConnectionError);
  created.on('connect', _noteAnswer);
  created.on('release', (error, client) => { if (!error) _noteAnswer(client); });
  return created;
}

function _getPool() {
  pool ??= _createPool({ min: 1, max: 4 });
  return pool;
}

async function _connect(source) {
  let client = await source.connect();
  // A connection not heard from since the last silence may have died with that one.
  while (_answeredAt.get(client) < _silentAt) {
    client.release(true);
    client = await source.connect();
  }
  return client;
}

function _timeLeft(started) {
  return Math.floor(GAME_SAVE_TIMEOUT_MS - (performance.now() - started));
}

async function _queryAndRelease(client, procedure, update, timeout) {
  let failed = true;
  client.on('error', _logConnectionError);
  try {
    if (timeout < 1) throw new Error('Game save timed out waiting for Postgres');
    const sql = `select public.${procedure}($1::uuid, $2::uuid, $3::integer, $4::uuid, $5::jsonb, $6::jsonb, $7::public.room_status)`;
    await client.query({
      text: update === WRITER_PROBE ? `${PROBE_WRITE_GRANTS} ${sql}` : sql,
      values: [update.p_room_id, update.p_generation, update.p_sequence, update.p_write_id,
        update.p_event, update.p_checkpoint, update.p_status],
      query_timeout: timeout,
    });
    failed = false;
  } catch (error) {
    if (update === WRITER_PROBE && error.code === 'P0002') failed = false;
    throw error;
  } finally {
    client.removeListener('error', _logConnectionError);
    // A lost acknowledgement can leave the statement running on this connection.
    client.release(failed);
  }
}

async function _savePooledGameUpdate(procedure, update, timing) {
  const client = await _connect(_getPool());
  timing.acquired = performance.now();
  const first = _queryAndRelease(client, procedure, update, _timeLeft(timing.started));
  if (update === WRITER_PROBE) return first;
  let saved = false;
  first.then(() => { saved = true; }, () => {});
  try {
    await _writeWithDeadline(first, FIRST_TRY_TIMEOUT_MS);
  } catch (error) {
    const timeLeft = _timeLeft(timing.started);
    // An error from the database is an answer, so the save is not sent again.
    if (error instanceof DatabaseError || timeLeft < FIRST_TRY_TIMEOUT_MS) return first;
    _silentAt = performance.now();
    console.warn('[game-save] no answer from Postgres, trying once more', {
      waitedMs: Math.round(_silentAt - timing.acquired),
      idleMs: Math.round(timing.acquired - _answeredAt.get(client)),
    });
    // The database may only be slow, so retries share one extra connection and the first try keeps running.
    retryPool ??= _createPool({ max: 1 });
    const retry = _connect(retryPool).then(spare => {
      const retryTime = _timeLeft(timing.started);
      if (!saved && retryTime >= FIRST_TRY_TIMEOUT_MS) return _queryAndRelease(spare, procedure, update, retryTime);
      spare.release();
      if (!saved) throw error;
    });
    // Both tries carry the same write ID, so either answer means the update is stored.
    const either = Promise.any([first, retry]).catch(({ errors }) => { throw errors[1]; });
    await _writeWithDeadline(either, timeLeft);
  }
}

async function _writeWithDeadline(request, timeout = GAME_SAVE_TIMEOUT_MS) {
  const controller = new AbortController();
  request.abortSignal?.(controller.signal);
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Game save timed out');
      controller.abort(error);
      reject(error);
    }, timeout);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function _gameSaveTransport() {
  return process.env.GAME_SAVE_DATABASE_URL ? 'pool' : 'https';
}

async function _sendGameUpdate(db, transport, procedure, update, timing) {
  if (transport === 'pool') {
    await _savePooledGameUpdate(procedure, update, timing);
  } else {
    const { error } = await _writeWithDeadline(db.rpc(procedure, update));
    if (error) throw error;
  }
}

async function probeGameWriter(db) {
  const transport = _gameSaveTransport();
  const timing = { started: performance.now(), acquired: null };
  try {
    await _sendGameUpdate(db, transport, 'save_game_update', WRITER_PROBE, timing);
    throw new Error('Game writer accepted a missing room');
  } catch (error) {
    if (error.code === 'P0002') return transport;
    const phase = transport === 'https' ? 'rpc' : (timing.acquired === null ? 'pool-acquire' : 'query');
    console.warn('[game-save] writer health check failed', { transport, phase });
    throw error;
  }
}

async function _runSave(db, update) {
  const transport = _gameSaveTransport();
  const procedure = update.p_status === 'completed' ? 'complete_game_update' : 'save_game_update';
  const timing = { started: performance.now(), acquired: null };
  let failed = true;
  try {
    await _sendGameUpdate(db, transport, procedure, update, timing);
    failed = false;
  } finally {
    const ended = performance.now();
    const elapsed = ended - timing.started;
    if (failed || (transport === 'pool' && elapsed >= 1000)) {
      console.info('[game-save] timing', JSON.stringify({
        at: new Date().toISOString(), transport, procedure,
        roomId: update.p_room_id, sequence: update.p_sequence, writeId: update.p_write_id,
        failed, totalMs: Math.round(elapsed),
        poolWaitMs: transport === 'pool' ? Math.round((timing.acquired ?? ended) - timing.started) : null,
        queryAndCommitMs: timing.acquired === null ? null : Math.round(ended - timing.acquired),
      }));
    }
  }
}

function saveGameUpdate(db, update) {
  const save = _runSave(db, update).finally(() => _saves.delete(save));
  _saves.add(save);
  return save;
}

async function probeGameSavePool() {
  if (!process.env.GAME_SAVE_DATABASE_URL) return;
  try {
    await _getPool().query({ text: 'select 1', query_timeout: GAME_SAVE_TIMEOUT_MS });
    console.info('[game-save] pool startup probe passed');
  } catch (error) {
    console.error('[game-save] pool startup probe failed', { code: error.code ?? 'POOL_CONFIGURATION_OR_CONNECTION' });
  }
}

async function closeGameSavePool() {
  // Ending the pool drops saves that still wait for a connection.
  await Promise.allSettled(_saves);
  await Promise.all([pool?.end(), retryPool?.end()]);
}

module.exports = { saveGameUpdate, probeGameWriter, probeGameSavePool, closeGameSavePool };

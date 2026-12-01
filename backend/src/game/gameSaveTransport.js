'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { performance } = require('node:perf_hooks');

const GAME_SAVE_TIMEOUT_MS = 10_000;
let pool;

function _logConnectionError(error) {
  console.warn('[game-save] Postgres connection closed', { code: error.code });
}

function _getPool() {
  if (pool) return pool;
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
  pool = new Pool({
    connectionString: url.href,
    ssl: {
      rejectUnauthorized: true,
      ca: url.hostname.endsWith('.pooler.supabase.com')
        ? readFileSync(path.join(__dirname, '../db/prod-ca-2021.crt'), 'utf8') : undefined,
    },
    min: 1,
    max: 4,
    connectionTimeoutMillis: GAME_SAVE_TIMEOUT_MS,
    idleTimeoutMillis: 60_000,
    allowExitOnIdle: true,
    application_name: 'literati-game-save',
  });
  pool.on('error', _logConnectionError);
  return pool;
}

async function _savePooledGameUpdate(procedure, update) {
  const started = performance.now();
  let acquired;
  let client;
  let failed = true;
  try {
    client = await _getPool().connect();
    acquired = performance.now();
    client.on('error', _logConnectionError);
    const remaining = Math.floor(GAME_SAVE_TIMEOUT_MS - (acquired - started));
    if (remaining < 1) throw new Error('Game save timed out waiting for Postgres');
    await client.query({
      text: `select public.${procedure}($1::uuid, $2::uuid, $3::integer, $4::uuid, $5::jsonb, $6::jsonb, $7::public.room_status)`,
      values: [update.p_room_id, update.p_generation, update.p_sequence, update.p_write_id,
        update.p_event, update.p_checkpoint, update.p_status],
      query_timeout: remaining,
    });
    failed = false;
  } finally {
    if (client) {
      client.removeListener('error', _logConnectionError);
      // A lost acknowledgement can leave the statement running on this connection.
      client.release(failed);
    }
    const ended = performance.now();
    if (failed || ended - started >= 1000) {
      console.info('[game-save] Postgres timing', JSON.stringify({
        roomId: update.p_room_id, sequence: update.p_sequence, failed,
        poolWaitMs: Math.round((acquired ?? ended) - started),
        queryAndCommitMs: acquired === undefined ? null : Math.round(ended - acquired),
      }));
    }
  }
}

async function _writeWithDeadline(request) {
  const controller = new AbortController();
  request.abortSignal?.(controller.signal);
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Game save timed out');
      controller.abort(error);
      reject(error);
    }, GAME_SAVE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function saveGameUpdate(db, update) {
  const procedure = update.p_status === 'completed' ? 'complete_game_update' : 'save_game_update';
  if (process.env.GAME_SAVE_DATABASE_URL) return _savePooledGameUpdate(procedure, update);
  const { error } = await _writeWithDeadline(db.rpc(procedure, update));
  if (error) throw error;
}

async function closeGameSavePool() {
  if (pool) await pool.end();
}

module.exports = { saveGameUpdate, closeGameSavePool };

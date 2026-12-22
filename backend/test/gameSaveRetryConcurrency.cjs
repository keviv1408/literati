const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const pg = require('pg');

const { PGHOST: host, PGPORT: port = 5432, PGUSER, PGDATABASE = PGUSER } = process.env;
const { Pool } = pg;
// The game server always asks for TLS, which this test database does not have.
pg.Pool = class extends Pool {
  constructor(options) { super({ ...options, ssl: false }); }
};
const { closeGameSavePool, saveGameUpdate } = require('../src/game/gameSaveTransport');

const links = [];
const proxy = net.createServer(client => {
  const server = net.connect(port, host);
  const link = { client, server, toServer: true, toClient: true };
  links.push(link);
  client.on('data', data => { if (link.toServer) server.write(data); });
  server.on('data', data => { if (link.toClient) client.write(data); });
  client.on('end', () => { if (link.toServer) server.end(); });
  for (const socket of [client, server]) socket.on('error', () => {});
});

const db = new Pool();
const rooms = [];
const accounts = [randomUUID(), randomUUID()];

function _breakOpenConnections(broken) {
  for (const link of links) Object.assign(link, broken);
}

async function _startGame() {
  const game = { room: randomUUID(), generation: randomUUID(), sequence: -1 };
  rooms.push(game.room);
  await db.query(
    `insert into public.rooms (id, code, invite_code, player_count, card_removal_variant, status, game_start_id)
     values ($1, $2, $3, 6, 'remove_7s', 'starting', $4)`,
    [game.room, game.room.slice(0, 6).toUpperCase(), game.room.slice(0, 16), game.generation],
  );
  await _save(game, { checkpoint: { status: 'active' } });
  return game;
}

async function _save(game, { checkpoint = null, status = 'in_progress' } = {}) {
  const started = performance.now();
  await saveGameUpdate(null, {
    p_room_id: game.room, p_generation: game.generation, p_sequence: game.sequence += 1, p_write_id: randomUUID(),
    p_event: checkpoint ? null : { changes: [] }, p_checkpoint: checkpoint, p_status: status,
  });
  return performance.now() - started;
}

function _finishGame(game) {
  return _save(game, {
    status: 'completed',
    checkpoint: {
      status: 'completed', winner: 1, moveHistory: [],
      players: accounts.map((playerId, i) => ({ playerId, teamId: i + 1 })),
    },
  });
}

async function _assertSaved(game, updates) {
  const { rows: [saved] } = await db.query(
    `select game_sequence, (select count(*)::integer from public.game_updates where room_id = id) as updates
       from public.rooms where id = $1`, [game.room]);
  assert.deepEqual(saved, { game_sequence: game.sequence, updates });
}

async function _assertCreditedOnce(game, games) {
  const { rows: [credit] } = await db.query(
    `select (select count(*)::integer from public.reward_finishes where match_generation = $1) as finishes,
            (select array_agg(games_completed) from public.user_stats where user_id = any($2)) as games`,
    [game.generation, accounts]);
  assert.deepEqual(credit, { finishes: 2, games: [games, games] });
}

async function _deadIdleConnections() {
  const [game] = await Promise.all([_startGame(), _startGame()]);
  assert.equal(links.length, 2);
  _breakOpenConnections({ toServer: false, toClient: false });
  assert(await _save(game) < 5_000);
  assert(await _save(game) < 5_000);
  assert(await _save(game) < 1_000);
  await _assertSaved(game, 3);
}

async function _lostAnswers() {
  const game = await _startGame();
  for (const [save, updates] of [[_save, 1], [_finishGame, 0]]) {
    // Leaves an idle connection behind for the save to pick up.
    await _startGame();
    _breakOpenConnections({ toClient: false });
    const saving = save(game);
    await sleep(1_000);
    await _assertSaved(game, updates);
    assert(await saving > 2_000);
    await _assertSaved(game, updates);
  }
  await _assertCreditedOnce(game, 1);
}

async function _slowFirstTry() {
  const game = await _startGame();
  const holder = await db.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from public.rooms where id = $1 for update', [game.room]);
    const saving = _finishGame(game);
    await sleep(4_000);
    const { rows: [{ waiting }] } = await db.query(
      `select count(*)::integer as waiting from pg_stat_activity
        where usename = 'literati_game_writer' and state = 'active' and wait_event_type = 'Lock'`);
    assert.equal(waiting, 2);
    await holder.query('commit');
    assert(await saving < 5_000);
  } finally {
    holder.release(true);
  }
  await _assertSaved(game, 0);
  await _assertCreditedOnce(game, 2);
}

async function _slowDatabase() {
  const games = [];
  for (let i = 0; i < 8; i += 1) games.push(await _startGame());
  // Stands in for a second server during a deploy. The role may hold 8 connections.
  const otherServer = new pg.Client({ host, port, user: 'literati_game_writer', database: PGDATABASE });
  const holder = await db.connect();
  try {
    await otherServer.connect();
    await holder.query('begin');
    await holder.query('lock table public.rooms in access exclusive mode');
    const saving = Promise.all(games.map(game => _save(game)));
    await Promise.race([saving, sleep(5_000)]);
    await holder.query('commit');
    await saving;
  } finally {
    holder.release(true);
    await otherServer.end();
  }
  for (const game of games) await _assertSaved(game, 1);
}

async function _closedConnection() {
  const game = await _startGame();
  const holder = await db.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from public.rooms where id = $1 for update', [game.room]);
    const saving = _save(game);
    await sleep(500);
    for (const { client } of links) client.destroy();
    await sleep(500);
    await holder.query('commit');
    assert(await saving < 2_000);
  } finally {
    holder.release(true);
  }
  await _assertSaved(game, 1);
}

async function _refusedSave() {
  const game = await _startGame();
  game.sequence += 5;
  const opened = links.length;
  await assert.rejects(_save(game), { code: 'P0001' });
  assert.equal(links.length, opened);
}

async function run() {
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  process.env.GAME_SAVE_DATABASE_URL =
    `postgresql://literati_game_writer:test@127.0.0.1:${proxy.address().port}/${PGDATABASE}`;
  await db.query('insert into auth.users (id) select unnest($1::uuid[])', [accounts]);
  try {
    for (const check of [_deadIdleConnections, _lostAnswers, _slowFirstTry, _slowDatabase, _closedConnection, _refusedSave]) {
      await check();
      // The server notices a dead connection in time, and until then it counts against the role's limit.
      for (const { server, toClient } of links) if (!toClient) server.destroy();
    }
  } finally {
    await closeGameSavePool();
    for (const { client, server } of links) {
      client.destroy();
      server.destroy();
    }
    proxy.close();
    await db.query('delete from public.reward_finishes where credited_account = any($1)', [accounts]);
    await db.query('delete from public.rooms where id = any($1)', [rooms]);
    await db.query('delete from auth.users where id = any($1)', [accounts]);
    await db.end();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const WebSocket = require('ws');
const { RULES_VERSION } = require('../safety/rules');

const saves = [];
const held = {};
let db;
let child;
let origin;
let playerId;
let token;

/** Every seat belongs to a bot, so the game would be abandoned if the last waiting player's close were handled. */
function _savedGame(code) {
  const players = Array.from({ length: 6 }, (_, i) => ({
    playerId: `bot-${i}`, displayName: `Bot ${i}`, seatIndex: i, teamId: i % 2 + 1, isBot: true, isGuest: false,
  }));
  Object.assign(players[1], { playerId, isGuest: true, botReplacedAt: 1 });
  return {
    id: code, code, status: 'in_progress',
    game_state: {
      variant: 'remove_7s', playerCount: 6, status: 'active', currentTurnPlayerId: 'bot-0', players, botDelayMs: 60_000,
      hands: Object.fromEntries(players.map((player, i) => [player.playerId, [`${i + 1}_s`]])),
      declaredSuits: {}, scores: { team1: 1, team2: 0 }, lastMove: null, winner: null, tiebreakerWinner: null, moveHistory: [],
    },
  };
}

function _rooms(query) {
  const code = query.get('code')?.replace('eq.', '');
  if (code === 'LOBBY1') return [{ id: code, code, status: 'waiting', host_guest_id: playerId, is_matchmaking: false, player_count: 6 }];
  return code ? [_savedGame(code)] : [{ id: 'any' }];
}

/** Holds the reply until the test calls the returned function. */
function _hold(name) {
  return new Promise(arrived => {
    held[name] = reply => arrived(reply);
  });
}

async function _answer(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { pathname, searchParams } = new URL(req.url, 'http://db');
  const reply = value => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(value));
  if (pathname.endsWith('/save_game_update')) {
    const save = JSON.parse(body);
    saves.push(save);
    if (save.p_room_id === 'SAVING') return held.save(() => reply(null));
    return reply(null);
  }
  if (pathname.endsWith('/player_safety')) {
    return reply(Object.fromEntries(JSON.parse(body).p_player_ids.map(id => [id, {
      ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
    }])));
  }
  if (!pathname.endsWith('/rooms')) return reply([]);
  if (!searchParams.has('code')) return held.request(() => reply(_rooms(searchParams)));
  reply(_rooms(searchParams));
}

function _connect(route) {
  const ws = new WebSocket(`${origin.replace('http', 'ws')}${route}?token=${token}`);
  const frames = [];
  ws.on('message', data => frames.push(JSON.parse(data)));
  return { frames, closed: once(ws, 'close') };
}

async function _until(probe) {
  while (!(await probe())) await sleep(20);
}

beforeAll(async () => {
  db = http.createServer(_answer).listen(0, '127.0.0.1');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await Promise.all([once(db, 'listening'), once(probe, 'listening')]);
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  // Outside the backend folder, so no local .env can point this server at a real database.
  child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    cwd: os.tmpdir(), stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), SUPABASE_URL: `http://127.0.0.1:${db.address().port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test', SUPABASE_ANON_KEY: 'test', GAME_SAVE_DATABASE_URL: '',
    },
  });
  await _until(() => fetch(`${origin}/health`).then(response => response.ok, () => false));
  const guest = await fetch(`${origin}/api/auth/guest`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName: 'Player', ageGroup: 'adult', rulesVersion: RULES_VERSION }),
  }).then(response => response.json());
  token = guest.token;
  playerId = guest.session.sessionId;
}, 20_000);

afterAll(() => {
  child.kill('SIGKILL');
  db.closeAllConnections();
  db.close();
});

test('SIGTERM drops every player at once, finishes requests and saves, and writes nothing for the dropped players', async () => {
  const saving = _hold('save');
  const requested = _hold('request');
  const lobby = _connect('/ws/room/LOBBY1');
  const game = _connect('/ws/game/BOTS01');
  _connect('/ws/game/SAVING');
  await _until(() => lobby.frames.some(frame => frame.type === 'connected'));
  await _until(() => game.frames.some(frame => frame.type === 'reclaim_queued'));
  // Without keep-alive, so the exit waits for the reply and not for an idle connection.
  const request = once(http.get(`${origin}/health/db`, { agent: false }), 'response');
  const [finishSave, finishRequest] = await Promise.all([saving, requested]);
  const exited = once(child, 'exit');

  child.kill('SIGTERM');
  await Promise.all([lobby.closed, game.closed]);
  for (const { frames } of [lobby, game]) {
    expect(frames.at(-1)).toEqual({ type: 'closing', code: 1012, reason: 'Server restarting' });
  }

  finishRequest();
  const [response] = await request;
  expect(response.statusCode).toBe(200);
  response.resume();
  await sleep(300);
  expect(child.exitCode).toBeNull();

  finishSave();
  const answered = Date.now();
  expect(await exited).toEqual([0, null]);
  expect(Date.now() - answered).toBeLessThan(2_000);
  // The two games connect at the same moment, so either save can come first.
  expect(saves.map(save => [save.p_room_id, save.p_status]).sort()).toEqual([['BOTS01', 'in_progress'], ['SAVING', 'in_progress']]);
}, 10_000);

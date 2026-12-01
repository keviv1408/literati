'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const { values } = parseArgs({ options: {
  root: { type: 'string', default: path.resolve(__dirname, '../..') },
  protocol: { type: 'string', default: 'delta-v2' },
  compression: { type: 'string', default: 'configured' },
  out: { type: 'string' },
} });
const root = path.resolve(values.root);
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/game-68.json')));
const load = file => require(path.join(root, file));
const ts = load('frontend/node_modules/typescript');
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, file);
const { expandGameMessage } = require(path.join(__dirname, '../../frontend/src/lib/gameUpdates.ts'));
const WebSocket = load('backend/node_modules/ws');
const OriginalServer = WebSocket.WebSocketServer;
const deflate = values.compression === 'configured' ? undefined : values.compression === 'off' ? false : {
  threshold: Number(values.compression), serverNoContextTakeover: true, clientNoContextTakeover: true,
  zlibDeflateOptions: { level: 3, memLevel: 4 }, serverMaxWindowBits: 10, clientMaxWindowBits: 10, concurrencyLimit: 4,
};
WebSocket.WebSocketServer = class extends OriginalServer {
  constructor(options) { super(deflate === undefined ? options : { ...options, perMessageDeflate: deflate }); }
};
const timing = load('backend/src/game/askTiming');
const normalTiming = timing.getAskTiming;
timing.getAskTiming = (...args) => Object.fromEntries(Object.entries(normalTiming(...args)).map(([key, ms]) => [key, Math.round(ms / 250)]));
const { createStandin } = load('e2e/soak/standin');
const { createGuestSession } = load('backend/src/sessions/guestSessionStore');
const state = load('backend/src/game/gameState');
const store = load('backend/src/game/gameStore');
const { startGameJournal } = load('backend/src/game/gameJournal');
const { getSupabaseClient } = load('backend/src/db/supabase');
const game = load('backend/src/game/gameSocketServer');
const roomCode = 'METRIC';
const roomId = '12345678-2233-4422-8741-000000000001';
const generation = '12345678-2233-4422-8741-000000000002';
const spectatorToken = 'F'.repeat(32);
const traffic = [];
let phase = -1;
const wire = [];
const sockets = [];
const latencies = [];
const observations = [];
const recipientByToken = new Map();
const _json = object => JSON.parse(JSON.stringify(object));
const _stripTimes = value => {
  if (Array.isArray(value)) return value.map(_stripTimes);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).filter(([key]) => !['ts', 'voiceEventId', 'serverTime', 'expiresAt'].includes(key)).map(([key, val]) => [key, _stripTimes(val)]));
};
async function _listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
async function _until(check, label) {
  const deadline = performance.now() + 10000;
  while (!check()) {
    if (performance.now() > deadline) throw Error('Timed out: ' + label);
    await sleep(1);
  }
}
function _instrument(ws, req) {
  const params = new URL(req.url, 'http://localhost').searchParams;
  const recipient = params.has('spectatorToken') ? 6 : recipientByToken.get(params.get('token'));
  assert.notEqual(recipient, undefined);
  const queued = [];
  let buffer = Buffer.alloc(0);
  const send = ws.send;
  ws.send = function (raw, ...args) {
    const message = JSON.parse(raw);
    queued.push({ type: message.type, decodedBytes: Buffer.byteLength(raw) });
    return send.call(this, raw, ...args);
  };
  const write = ws._socket.write;
  ws._socket.write = function (chunk, ...args) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    while (buffer.length >= 2) {
      const first = buffer[0], second = buffer[1];
      let length = second & 127, header = 2;
      if (length === 126) { if (buffer.length < 4) break; length = buffer.readUInt16BE(2); header = 4; }
      else if (length === 127) { if (buffer.length < 10) break; length = Number(buffer.readBigUInt64BE(2)); header = 10; }
      if (second & 128) header += 4;
      if (buffer.length < header + length) break;
      const opcode = first & 15;
      if (opcode === 1 || opcode === 2) {
        assert(first & 128, 'fragmented messages are not expected');
        const message = queued.shift();
        assert(message, 'unmatched outgoing frame');
        wire.push({ ...message, recipient, wireBytes: header + length, compressed: Boolean(first & 64) });
      }
      buffer = buffer.subarray(header + length);
    }
    return write.call(this, chunk, ...args);
  };
}
function _consume(view, incoming) {
  for (const message of expandGameMessage(incoming, view.spectating)) {
    switch (message.type) {
      case 'game_init':
        Object.assign(view, { state: message.gameState, players: message.players, myHand: message.myHand, askHistory: message.askHistory, results: [] });
        break;
      case 'spectator_init':
        Object.assign(view, { state: message.gameState, players: message.players, hands: message.hands, moveHistory: message.moveHistory, results: [] });
        break;
      case 'game_state': view.state = message.state; break;
      case 'game_players': view.players = message.players; break;
      case 'hand_update': view.myHand = message.hand; break;
      case 'spectator_hands': view.hands = message.hands; view.moveHistory = message.moveHistory; break;
      case 'game_delta': {
        Object.assign(view.state, message.state);
        if (view.state.askHandoffFrom === null) delete view.state.askHandoffFrom;
        const byId = new Map((message.players ?? []).map(player => [player.playerId, player]));
        view.players = view.players.map(player => {
          const next = { ...player, ...byId.get(player.playerId) };
          if (message.state?.currentTurnPlayerId !== undefined) next.isCurrentTurn = player.playerId === message.state.currentTurnPlayerId;
          if (next.customTaunts === null) delete next.customTaunts;
          return next;
        });
        break;
      }
      case 'spectator_delta':
        Object.assign(view.hands, message.hands);
        if (message.moveHistory) view.moveHistory.push(...message.moveHistory);
        break;
      case 'ask_result':
        if (!view.spectating) {
          const { askerId, targetId, cardId, success } = message;
          view.askHistory.push({ askerId, targetId, cardId, success });
        }
        view.results.push(message);
        break;
      case 'declaration_result': case 'declarationFailed': view.results.push(message); break;
      case 'error': throw Error(JSON.stringify(message));
    }
  }
}
function _verify(gs, clients) {
  for (const { view, id } of clients) {
    assert.deepEqual(view.state, _json(state.serializePublicState(gs)));
    assert.deepEqual(view.players, _json(state.serializePlayers(gs)));
    if (view.spectating) {
      assert.deepEqual(view.hands, _json(state.serializeSpectatorHands(gs)));
      assert.deepEqual(view.moveHistory, _json(state.serializeSpectatorMoveHistory(gs)));
    } else {
      assert.deepEqual(view.myHand, [...gs.hands.get(id)]);
      assert.deepEqual(view.askHistory, _json(state.serializeForPlayer(gs, id).askHistory));
    }
  }
}
function _report(frames) {
  const byType = {};
  for (const frame of frames) {
    const totals = byType[frame.type] ??= { messages: 0, decodedBytes: 0, wireBytes: 0, compressedMessages: 0 };
    totals.messages++;
    totals.decodedBytes += frame.decodedBytes;
    totals.wireBytes += frame.wireBytes ?? 0;
    totals.compressedMessages += Number(frame.compressed ?? false);
  }
  return { messages: frames.length, decodedBytes: frames.reduce((n, frame) => n + frame.decodedBytes, 0), wireBytes: frames.reduce((n, frame) => n + (frame.wireBytes ?? 0), 0), byType };
}
async function main() {
  assert(!process.env.GAME_SAVE_DATABASE_URL && !process.env.GAME_SAVE_BENCHMARK_HOST_IDS, 'Run without live save settings');
  const standin = createStandin();
  const dbPort = await _listen(standin.server);
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + dbPort;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'offline-standin';
  const db = getSupabaseClient();
  const { error } = await db.from('rooms').insert({ code: roomCode, id: roomId, invite_code: 'FIXEDINV', spectator_token: spectatorToken,
    player_count: 6, card_removal_variant: 'remove_7s', status: 'starting', game_start_id: generation });
  assert.ifError(error);
  const guests = fixture.initial.players.map((player, i) => createGuestSession(player.displayName, player.avatarId, ('offline-only-key-' + i).padEnd(40, '0')));
  guests.forEach((guest, i) => {
    assert.equal(guest.session.sessionId, fixture.initial.players[i].playerId);
    recipientByToken.set(guest.token, i);
  });
  const gs = state.restoreGameState(fixture.initial, roomCode, roomId);
  startGameJournal(gs, generation);
  store.setGame(roomCode, gs);
  await state.persistGameState(gs, db);
  const server = http.createServer();
  const wss = game.attachGameSocketServer(server);
  wss.prependListener('connection', _instrument);
  const port = await _listen(server);
  global.gc?.();
  const beforeMemory = process.memoryUsage();
  let peakMemory = { ...beforeMemory };
  const sample = setInterval(() => {
    const next = process.memoryUsage();
    for (const key of Object.keys(next)) peakMemory[key] = Math.max(peakMemory[key], next[key]);
  }, 5);
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  const clients = [];
  const protocols = values.protocol.split(',');
  const _connect = async (index, replacement = false) => {
    const protocol = protocols[index % protocols.length];
    const spectating = index === 6;
    const id = spectating ? 'spectator' : guests[index].session.sessionId;
    const query = spectating ? 'spectatorToken=' + spectatorToken : 'token=' + guests[index].token;
    const view = { spectating };
    const frames = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/game/${roomCode}?${query}` + (protocol === 'legacy' ? '' : '&updates=' + protocol));
    sockets.push(ws);
    ws.on('error', error => { throw error; });
    ws.on('message', raw => {
      const message = JSON.parse(raw);
      const frame = { phase, recipient: index, type: message.type, decodedBytes: raw.length, raw: raw.toString() };
      if (!spectating) {
        assert(!['spectator_delta', 'spectator_hands', 'spectator_init'].includes(message.type));
        assert(!Object.hasOwn(message, 'hands') && !Object.hasOwn(message, 'moveHistory'));
      }
      assert(!raw.includes(Buffer.from('guestRecoveryKey')));
      traffic.push(frame); frames.push(frame);
      _consume(view, message);
    });
    await _until(() => view.state && frames.some(frame => frame.type.endsWith('_init')), 'init ' + index);
    if (replacement) clients[index].ws.terminate();
    clients[index] = { ws, view, frames, id };
    return clients[index];
  };
  for (let i = 0; i < 7; i++) await _connect(i);
  await sleep(5);
  _verify(gs, clients);
  for (const [moveIndex, { seat, command }] of fixture.moves.entries()) {
    phase = moveIndex;
    assert.equal(gs.currentTurnPlayerId, clients[seat].id, 'recorded turn ' + moveIndex);
    const startCounts = clients.map(client => client.frames.length);
    const sentAt = performance.now();
    const resultType = { ask_card: 'ask_result', declare_suit: 'declaration_result', choose_next_turn: 'post_declaration_turn_selected' }[command.type];
    const reached = new Set();
    const listeners = clients.map((client, index) => {
      const listener = raw => {
        if (JSON.parse(raw).type === resultType) {
          reached.add(index);
          if (reached.size === 7) latencies.push(performance.now() - sentAt);
        }
      };
      client.ws.on('message', listener);
      return listener;
    });
    clients[seat].ws.send(JSON.stringify(command));
    await _until(() => reached.size === 7, 'result ' + moveIndex);
    await _until(() => !gs.askHandoff, 'handoff ' + moveIndex);
    await _until(() => clients.every((client, index) => client.frames.slice(startCounts[index]).some(frame => ['turn_timer', 'post_declaration_timer', 'post_declaration_turn_selected', 'game_over'].includes(frame.type))), 'action settled ' + moveIndex);
    await sleep(2);
    clients.forEach((client, index) => client.ws.off('message', listeners[index]));
    _verify(gs, clients);
    observations.push(_stripTimes(clients.map(({ view }) => _json(view))));
    if (moveIndex === 24) {
      await _connect(2, true);
      await _connect(6, true);
      await sleep(3);
      _verify(gs, clients);
    }
  }
  assert.equal(gs.status, 'completed');
  assert.deepEqual(_stripTimes(gs.moveHistory), fixture.expectedHistory);
  assert.deepEqual(gs.scores, fixture.expectedScores);
  assert.deepEqual(standin.refused, []);
  assert.deepEqual(standin.unknown, []);
  await sleep(10);
  clearInterval(sample);
  const cpu = process.cpuUsage(cpuStart);
  global.gc?.();
  const afterMemory = process.memoryUsage();
  assert(wire.filter(frame => frame.type === 'heartbeat').every(frame => !frame.compressed), 'heartbeats stay uncompressed');
  assert.equal(wire.length, traffic.length, 'wire frames match decoded messages');
  assert.equal(wire.reduce((n, f) => n + f.decodedBytes, 0), traffic.reduce((n, f) => n + f.decodedBytes, 0));
  const report = {
    root, protocol: values.protocol, compression: wss.options.perMessageDeflate, node: process.version, platform: process.platform,
    commands: fixture.moves.length, gameMoves: gs.moveHistory.length, asks: gs.moveHistory.filter(m => m.type === 'ask').length,
    fixtureSha256: createHash('sha256').update(JSON.stringify(fixture)).digest('hex'),
    observationsSha256: createHash('sha256').update(JSON.stringify(observations)).digest('hex'),
    scores: gs.scores, total: _report(wire),
    players: _report(wire.filter(frame => frame.recipient < 6)), spectator: _report(wire.filter(frame => frame.recipient === 6)),
    runtime: { wallMs: performance.now() - wallStart, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
      beforeMemory, peakMemory, afterMemory, resultLatencyP50Ms: latencies.sort((a,b) => a-b)[Math.floor(latencies.length * .5)], resultLatencyP95Ms: latencies[Math.floor(latencies.length * .95)] },
    negotiatedExtensions: clients.map(({ ws }) => ws.extensions),
  };
  if (values.out) {
    fs.writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(values.out.replace(/\.json$/, '') + '-traffic.json', JSON.stringify(traffic));
    fs.writeFileSync(values.out.replace(/\.json$/, '') + '-observations.json', JSON.stringify(observations));
  }
  console.log(JSON.stringify(report, null, 2));
  for (const ws of sockets) ws.terminate();
  game.cancelTurnTimer(roomCode); game.cancelBotTimer(roomCode); game._cancelAskHandoff(gs);
  game._clearAllReconnectWindows(); game._clearAllSeatHolds();
  wss.close(); server.close(); standin.server.close();
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

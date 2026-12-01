'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const WebSocket = require('../../backend/node_modules/ws');

const { values } = parseArgs({ options: {
  traffic: { type: 'string' }, threshold: { type: 'string', default: 'off' },
  rooms: { type: 'string', default: '10' }, repeats: { type: 'string', default: '10' },
  out: { type: 'string' }, server: { type: 'boolean', default: false },
} });
const traffic = JSON.parse(fs.readFileSync(values.traffic));
const rooms = Number(values.rooms);
const repeats = Number(values.repeats);
const groups = [...Map.groupBy(traffic, frame => frame.phase).values()];
const compression = values.threshold === 'off' ? false : {
  threshold: Number(values.threshold), serverNoContextTakeover: true, clientNoContextTakeover: true,
  zlibDeflateOptions: { level: 3, memLevel: 4 }, serverMaxWindowBits: 10, clientMaxWindowBits: 10, concurrencyLimit: 4,
};

async function _server() {
  const server = http.createServer();
  const wss = new WebSocket.WebSocketServer({ server, perMessageDeflate: compression });
  const peers = new Map();
  wss.on('connection', (ws, req) => peers.set(req.url.slice(1), ws));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.send({ port: server.address().port });
  let beforeMemory, peakMemory, started, cpuStarted, sample;
  process.on('message', message => {
    if (message.type === 'start') {
      global.gc?.();
      beforeMemory = process.memoryUsage();
      peakMemory = { ...beforeMemory };
      started = performance.now(); cpuStarted = process.cpuUsage();
      sample = setInterval(() => {
        const memory = process.memoryUsage();
        for (const key of Object.keys(memory)) peakMemory[key] = Math.max(memory[key], peakMemory[key]);
      }, 2);
      process.send({ ready: true });
    } else if (message.type === 'batch') {
      for (let room = 0; room < rooms; room++) {
        for (const frame of groups[message.group]) peers.get(`${room}/${frame.recipient}`).send(frame.raw);
      }
    } else if (message.type === 'finish') {
      clearInterval(sample);
      const cpu = process.cpuUsage(cpuStarted);
      const wallMs = performance.now() - started;
      global.gc?.();
      process.send({ result: { serverCpuUserMs: cpu.user / 1000, serverCpuSystemMs: cpu.system / 1000,
        wallMs, beforeMemory, peakMemory, afterMemory: process.memoryUsage() } });
    } else if (message.type === 'stop') process.exit(0);
  });
}
async function _client() {
  const child = fork(__filename, [...process.argv.slice(2), '--server'], { execArgv: ['--expose-gc'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const _reply = predicate => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('server reply timeout')), 30000);
    const listener = message => { if (predicate(message)) { clearTimeout(timer); child.off('message', listener); resolve(message); } };
    child.on('message', listener);
  });
  const { port } = await _reply(message => message.port);
  const sockets = [];
  let received = 0, payloadBytes = 0, wireBytes = 0, onBatch;
  for (let room = 0; room < rooms; room++) {
    for (let seat = 0; seat < 7; seat++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/${room}/${seat}`);
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws._socket.on('data', chunk => { wireBytes += chunk.length; });
      ws.on('message', raw => { received++; payloadBytes += raw.length; onBatch?.(); });
      sockets.push(ws);
    }
  }
  const ready = _reply(message => message.ready);
  child.send({ type: 'start' }); await ready;
  const latencies = [];
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const [index, group] of groups.entries()) {
      const target = received + group.length * rooms;
      const started = performance.now();
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('delivery timeout')), 10000);
        onBatch = () => { if (received === target) { clearTimeout(timer); resolve(); } };
      });
      child.send({ type: 'batch', group: index });
      await done;
      onBatch = null;
      latencies.push(performance.now() - started);
    }
  }
  const result = _reply(message => message.result);
  child.send({ type: 'finish' });
  const { result: runtime } = await result;
  assert.equal(received, traffic.length * rooms * repeats);
  assert.equal(payloadBytes, traffic.reduce((total, frame) => total + Buffer.byteLength(frame.raw), 0) * rooms * repeats);
  latencies.sort((a,b) => a-b);
  const report = { threshold: values.threshold, rooms, sockets: sockets.length, repeats, messages: received, decodedBytes: payloadBytes,
    wireBytes, negotiated: [...new Set(sockets.map(ws => ws.extensions))],
    ...runtime, burstLatencyP50Ms: latencies[Math.floor(latencies.length * .5)], burstLatencyP95Ms: latencies[Math.floor(latencies.length * .95)],
    burstLatencyMaxMs: latencies.at(-1), serverCpuMsPer1000Messages: (runtime.serverCpuUserMs + runtime.serverCpuSystemMs) / received * 1000,
    node: process.version, platform: process.platform,
  };
  if (values.out) fs.writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  for (const ws of sockets) ws.terminate();
  child.send({ type: 'stop' });
}
(values.server ? _server() : _client()).catch(error => { console.error(error); process.exit(1); });

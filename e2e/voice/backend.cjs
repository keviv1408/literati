'use strict';

// Preloaded into the backend that three-players.mjs starts. Only this process has the Daily key, so it also ends the call.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const DAILY_URL = 'https://api.daily.co/v1';
const BACKEND_SRC = path.resolve(__dirname, '../../backend/src');
const { DAILY_ENV_FILE, DAILY_STANDIN_URL } = process.env;
const CALL_LIMIT_MS = Number(process.env.CALL_LIMIT_MS);

function _readDailySettings() {
  if (DAILY_STANDIN_URL) return { DAILY_API_KEY: 'standin', DAILY_DOMAIN: 'standin.test' };
  const lines = readFileSync(DAILY_ENV_FILE, 'utf8').split('\n').filter((line) => /^(DAILY_API_KEY|DAILY_DOMAIN)=/.test(line));
  return parseEnv(lines.join('\n'));
}

const { DAILY_API_KEY, DAILY_DOMAIN } = _readDailySettings();
if (!DAILY_API_KEY || !DAILY_DOMAIN) throw new Error('DAILY_API_KEY and DAILY_DOMAIN are needed');
Object.assign(process.env, { DAILY_API_KEY, DAILY_DOMAIN });

const _fetch = globalThis.fetch;
let roomName = null;
let deadline = null;
let isOver = false;
/** The app's request for the room. */
let making = null;

function _scrub(value) {
  let text = JSON.stringify(value);
  const [domain] = DAILY_DOMAIN.replace(/^https?:\/\//, '').split('.');
  for (const [secret, name] of [[DAILY_API_KEY, '<key>'], [domain, '<domain>'], [roomName, '<room>']]) {
    if (secret) text = text.replaceAll(secret, name);
  }
  return JSON.parse(text.replace(/eyJ[\w.-]+/g, '<token>'));
}

// The log of the app names rooms and players.
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (text, ...rest) => write(
    String(text).replace(/\b([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, 'id:$1').replace(/\b[A-Z0-9]{6}\b/g, '<code>'), ...rest,
  );
}

function _tell(message) {
  if (process.connected) process.send(message);
}

async function _askDaily(route, init) {
  const at = Date.now();
  const response = await _fetch(`${DAILY_STANDIN_URL ?? DAILY_URL}${route}`, init);
  let answer = await response.clone().text();
  try {
    answer = JSON.parse(answer);
  } catch {
    // Not every answer is JSON.
  }
  // These two list the calls of everyone who uses this account.
  if (/^\/(presence|meetings)\b/.test(route)) answer = '<not kept>';
  _tell({ daily: _scrub({
    at, ms: Date.now() - at, status: response.status, request: `${init.method ?? 'GET'} ${route}`,
    sent: init.body && JSON.parse(init.body), answer,
  }) });
  return response;
}

function _ask(method, route) {
  return _askDaily(route, { method, headers: { Authorization: `Bearer ${DAILY_API_KEY}` }, signal: AbortSignal.timeout(5_000) });
}

/** True once Daily says that the room is gone, or when there never was one. Nobody can make a room or join after it. */
async function deleteRoom() {
  isOver = true;
  await making?.catch(() => {});
  for (let tries = 0; roomName && tries < 5; tries++) {
    try {
      await _ask('DELETE', `/rooms/${roomName}`);
      if ((await _ask('GET', `/rooms/${roomName}`)).status === 404) return true;
    } catch (error) {
      console.error('Could not delete the room:', error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return !roomName;
}

/** What Daily counted for this room, in seconds for each visit. */
async function countVisits() {
  const { data } = await (await _ask('GET', `/meetings?room=${roomName}&limit=10`)).json();
  const meetings = data.filter(({ room }) => room === roomName);
  return {
    isOver: meetings.length > 0 && meetings.every(({ ongoing }) => !ongoing),
    visits: meetings.flatMap(({ participants }) => participants.map(({ user_id: playerId, duration }) => ({ playerId, duration }))),
  };
}

globalThis.fetch = async (input, init) => {
  const url = String(input.url ?? input);
  if (!url.startsWith(DAILY_URL)) {
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('This backend may only call Daily and the local database');
    return _fetch(input, init);
  }
  const route = url.slice(DAILY_URL.length);
  roomName ??= route.match(/^\/rooms\/([^/]+)/)?.[1] ?? null;
  if (route !== '/rooms' && route !== '/meeting-tokens') return _askDaily(route, init);

  if (isOver) throw new Error('This call is over');
  const body = JSON.parse(init.body);
  if (route === '/rooms') {
    deadline = Date.now() + CALL_LIMIT_MS;
    setTimeout(() => {
      _tell({ isTimeUp: true });
      void deleteRoom();
    }, CALL_LIMIT_MS);
    Object.assign(body.properties, { exp: Math.ceil(deadline / 1000), eject_at_room_exp: true });
  } else {
    const secondsLeft = Math.floor((deadline - Date.now()) / 1000);
    if (secondsLeft < 1) throw new Error('The time for this call is over');
    // With Daily, the limit in a token wins over the room's.
    body.properties.eject_after_elapsed = Math.min(body.properties.eject_after_elapsed ?? secondsLeft, secondsLeft);
  }
  const request = _askDaily(route, { ...init, body: JSON.stringify(body) });
  if (route === '/rooms') making = request;
  return request;
};

const COMMANDS = {
  deleteRoom,
  countVisits,
  stopVoice: (playerId) => require(`${BACKEND_SRC}/safety/voiceLimits`).stopVoice(playerId),
  limitSession: (sessionId) => require(`${BACKEND_SRC}/lib/daily`).limitSession(roomName, sessionId, []),
};

process.on('message', async ({ id, command, args }) => {
  try {
    _tell({ id, value: await COMMANDS[command](...args) });
  } catch (error) {
    _tell({ id, value: `failed: ${error.message}` });
  }
});

// The script is gone, also after a crash or a kill.
process.on('disconnect', () => void deleteRoom().finally(() => process.exit()));

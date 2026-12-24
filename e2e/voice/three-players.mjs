/**
 * Who hears whom in a real voice call when one player blocks another. Three signed-in players play one game in the real
 * app, each in a browser of their own that sends a tone of its own. Run it by hand, never in CI: it uses about five
 * real voice minutes. Let nothing else run on the computer meanwhile.
 *
 * It needs macOS, the local Supabase with this repo's migrations, and the frontend pointed at it and at this script's
 * backend. In e2e/, because git ignores .env.local (its keys must never be committed):
 *   npx supabase status -o env > .env.local
 *   NEXT_PUBLIC_API_URL=http://localhost:3012 NEXT_PUBLIC_SUPABASE_URL=<API_URL> NEXT_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY> \
 *     npx next dev -p 3011 --webpack
 *   node --env-file=.env.local voice/three-players.mjs --use-real-minutes
 * It starts its own backend, so stop the dev backend. DAILY_API_KEY and DAILY_DOMAIN come from backend/.env, or from the
 * file that DAILY_ENV_FILE names. FRONTEND_URL and BACKEND_PORT change the addresses.
 *
 * The verdict of a case is about the block. A dropout between two players who should hear each other is listed on its
 * own at the end, with what the browsers, Daily and the pings say about it.
 *
 * The hooks for a stand-in, here and in backend.cjs, are for rehearsals without Daily. The stand-in is not in the repo.
 */
import { chromium } from '@playwright/test';
import { execFileSync, fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { GAP_MS, explain, gapsOf, judge, nameOf, pairsOf, playedAt, receivedAt } from './measure.mjs';
import { meter } from './meter.mjs';

const _need = createRequire(new URL('../../frontend/package.json', import.meta.url));
const { createServerClient } = _need('@supabase/ssr');
const { createClient } = _need('@supabase/supabase-js');

const HERE = import.meta.dirname;
const OUT = path.join(HERE, '../test-results/voice');
const TONES = { A: 700, B: 1100, C: 1700 };
const CALL_LIMIT_MS = 270_000;
const HOLD_MS = 4_000;
const CONTROL_MS = 17_000;
const OUTSIDE_HOST = '1.1.1.1';
const PAGE_LIMIT_MS = 3_000;
const SETTLE_LIMIT_MS = 12_000;
const LEFT_VOICE = "We turned voice off because we couldn't confirm the block.";
const JOIN_VOICE = 'Join voice with microphone on';

/** `standin` is for a rehearsal without Daily: { url: its API, script: what replaces daily-js in the page, callLimitMs }. */
export async function run({ standin } = {}) {
  if (!standin && !process.argv.includes('--use-real-minutes')) {
    throw new Error('This makes a real call and uses real voice minutes. Start it with --use-real-minutes.');
  }
  const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, FRONTEND_URL = 'http://localhost:3011', BACKEND_PORT = '3012' } = process.env;
  if (!API_URL?.startsWith('http://127.0.0.1:')) throw new Error('API_URL has to be the local Supabase');
  const backendUrl = `http://localhost:${BACKEND_PORT}`;
  if (await _answers(`${backendUrl}/health`)) throw new Error(`Stop the backend on ${BACKEND_PORT} first`);
  if (!await _answers(FRONTEND_URL)) throw new Error(`Start the frontend on ${FRONTEND_URL} first`);

  mkdirSync(OUT, { recursive: true });
  const started = Date.now();
  const rawFile = path.join(OUT, `${standin ? 'standin' : 'real'}-${started}.jsonl`);
  const callLimitMs = standin?.callLimitMs ?? CALL_LIMIT_MS;
  const db = createClient(API_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const players = [];
  const servers = [];
  const pings = { router: [], outside: [] };
  const loads = [];
  /** When A blocked B: { from, to }, as pressed. */
  const blocks = [];
  /** { name, at, to } */
  const cases = [];
  let endedAt = null;
  let roomCode = null;
  let stopped = null;
  let hasEnded = null;
  let failures = 0;

  // ── What is written down ──────────────────────────────────────────────────

  /** Player IDs become letters. No other ID and no address is kept whole. */
  function _named(value) {
    let text = JSON.stringify(value);
    for (const { id, letter } of players) text = text.replaceAll(id, letter);
    if (roomCode) text = text.replaceAll(roomCode, '<code>');
    text = text.replace(/https?:\/\/(?!localhost)[^"\\ ]+/g, '<url>').replace(/eyJ[\w.-]+/g, '<token>');
    return JSON.parse(text.replace(/\b([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, 'id:$1'));
  }
  /** What failed, with pictures of the pages next to the raw data. */
  async function _why(error) {
    await _collect().catch(() => {});
    await Promise.all(players.map(({ page, letter }) => page?.screenshot({ path: `${rawFile}-${letter}-${Date.now()}.png`, timeout: 3_000 }).catch(() => {})));
    return error.message.split('\n').slice(0, 3).join(' ');
  }
  const _keep = (row) => appendFileSync(rawFile, `${JSON.stringify(_named(row))}\n`);

  function _say(text) {
    _keep({ at: Date.now(), said: text });
    console.log(text);
  }

  // ── The computer and its network ──────────────────────────────────────────

  const [router] = execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8' }).match(/(?<=gateway: )\S+/) ?? [];
  if (!router) throw new Error('No router found');
  const helpers = Object.entries({ router, outside: OUTSIDE_HOST }).map(([name, host]) => {
    const ping = spawn('/sbin/ping', ['-i', '0.2', '-c', '2400', host], { stdio: ['ignore', 'pipe', 'ignore'] });
    ping.stdout.on('data', (text) => {
      for (const [, ms] of String(text).matchAll(/time=([\d.]+) ms/g)) {
        pings[name].push(Date.now());
        _keep({ ping: name, at: Date.now(), ms: Number(ms) });
      }
    });
    return ping;
  });
  const _load = () => {
    loads.push(os.loadavg()[0]);
    _keep({ load: loads.at(-1), at: Date.now() });
  };
  _load();
  const loadTimer = setInterval(_load, 1_000);

  // ── The backend ───────────────────────────────────────────────────────────

  const waiting = new Map();
  let lastId = 0;
  const log = openSync(path.join(OUT, 'backend.log'), 'w');
  const backend = fork(path.join(HERE, '../../backend/src/index.js'), {
    // No .env here for the backend to load, and Ctrl-C reaches only this script, so the backend can still delete the room.
    cwd: HERE,
    detached: true,
    execArgv: ['--require', path.join(HERE, 'backend.cjs')],
    stdio: ['ignore', log, log, 'ipc'],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', PORT: BACKEND_PORT, FRONTEND_URL,
      SUPABASE_URL: API_URL, SUPABASE_ANON_KEY: ANON_KEY, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY, GAME_SAVE_DATABASE_URL: '',
      DAILY_ENV_FILE: process.env.DAILY_ENV_FILE ?? path.join(HERE, '../../backend/.env'),
      CALL_LIMIT_MS: String(callLimitMs), ...(standin && { DAILY_STANDIN_URL: standin.url }),
    },
  });
  backend.on('message', ({ id, value, daily, isTimeUp }) => {
    if (daily) {
      _keep({ daily });
      if (/\/(eject|update-permissions)$/.test(daily.request)) {
        _say(`  Daily: ${JSON.stringify(_named({ request: daily.request, sent: daily.sent, status: daily.status, answer: daily.answer, ms: daily.ms }))}`);
      }
    }
    if (isTimeUp) void _stop('the time for this call is over');
    waiting.get(id)?.(value);
    waiting.delete(id);
  });
  backend.on('exit', () => {
    for (const answer of waiting.values()) answer('failed: the backend is gone');
    if (!hasEnded) void _stop('the backend is gone');
  });

  function _ask(command, ...args) {
    const id = ++lastId;
    return new Promise((resolve) => {
      if (!backend.connected) return resolve('failed: the backend is gone');
      waiting.set(id, resolve);
      backend.send({ id, command, args });
    });
  }

  // ── Players ───────────────────────────────────────────────────────────────

  async function _signIn(letter) {
    const run = randomBytes(3).toString('hex');
    const name = `Tone ${letter} ${run}`;
    const [email, password] = [`voice-${letter.toLowerCase()}-${run}@example.test`, randomBytes(12).toString('hex')];
    const { data, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    const cookies = [];
    const player = { letter, id: data.user.id, name, samples: [], stats: [], events: [], visits: [] };
    players.push(player);
    const named = await db.from('user_profiles').update({ display_name: name }).eq('id', player.id);
    if (named.error) throw named.error;
    // It writes the cookies that the app's own client reads.
    const client = createServerClient(API_URL, ANON_KEY, { cookies: { getAll: () => [], setAll: (all) => { cookies.push(...all); } } });
    const signedIn = await client.auth.signInWithPassword({ email, password });
    if (signedIn.error) throw signedIn.error;

    const tone = path.join(OUT, `tone-${letter}.wav`);
    writeFileSync(tone, _wav(TONES[letter]));
    // On a signal the script ends the call itself, and needs the browsers for that.
    player.browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${tone}`,
      '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    ] });
    const context = await player.browser.newContext();
    await context.addCookies(cookies.map((cookie) => ({ name: cookie.name, value: cookie.value, url: FRONTEND_URL })));
    // A frontend without its settings would use the live servers.
    await context.route(/\/\/[^/]*(supabase\.co|literationline\.com|onrender\.com|posthog\.com)/, (route) => {
      void _stop('the frontend asked a live server');
      return route.abort();
    });
    await context.addInitScript(() => {
      localStorage.setItem('literati_safety', JSON.stringify({ ageGroup: 'adult', rulesVersion: 1, answeredAt: Date.now() }));
    });
    await context.addInitScript(meter, TONES);
    if (standin) await context.addInitScript({ path: standin.script });
    player.page = await context.newPage();
    player.page.setDefaultTimeout(30_000);
    player.page.on('pageerror', ({ message }) => _keep({ page: letter, at: Date.now(), kind: 'page error', message }));
    player.page.on('response', async (response) => {
      if (response.status() < 400) return;
      const isOurs = new URL(response.url()).hostname === 'localhost';
      _keep({ page: letter, at: Date.now(), kind: 'refused', status: response.status(), ...(isOurs && { url: response.url(), answer: await response.text().catch(() => null) }) });
    });
    return player;
  }

  async function _startGame([a, b, c]) {
    await a.page.goto(FRONTEND_URL);
    await a.page.getByRole('button', { name: /Play now!/ }).click();
    await a.page.getByRole('button', { name: 'Create Room', exact: true }).click();
    await a.page.waitForURL('**/room/*');
    roomCode = new URL(a.page.url()).pathname.split('/').pop();
    for (const { page } of [b, c]) await page.goto(`${FRONTEND_URL}/room/${roomCode}`);
    await a.page.getByTestId('lobby-player-count').filter({ hasText: /^3\// }).waitFor({ state: 'attached' });
    await a.page.getByRole('switch', { name: 'Voice chat' }).click();
    await a.page.getByRole('switch', { name: 'Voice chat', checked: true }).waitFor();
    await a.page.getByTestId('start-game-btn').click();
    for (const { page } of players) await page.getByRole('button', { name: JOIN_VOICE }).waitFor();
  }

  // ── What a player does ────────────────────────────────────────────────────

  // The app shows Leave also during the join.
  const _micButton = ({ page }) => page.getByRole('button', { name: /^(Mute|Unmute) microphone$/ });
  const _isIn = (player) => _micButton(player).isVisible();

  async function _join(player) {
    if (stopped) throw new Error(stopped);
    // The live server settles a left call from Daily's webhook. This backend gets none, so it would find no minutes left.
    const { error } = await db.from('voice_windows').delete().eq('account_id', player.id);
    if (error) throw error;
    if (stopped) throw new Error(stopped);
    const visit = { from: Date.now(), to: null };
    player.visits.push(visit);
    await player.page.getByRole('button', { name: JOIN_VOICE }).click();
    const message = player.page.locator('.header-voice-error');
    await _micButton(player).or(message).first().waitFor();
    if (!await _isIn(player)) throw new Error(`${player.letter} could not join voice: ${await message.textContent()}`);
    return _clickOf(player, JOIN_VOICE, visit.from);
  }

  function _endVisit({ visits }, at = Date.now()) {
    const visit = visits.at(-1);
    if (visit) visit.to ??= at;
  }

  async function _leave(player) {
    _endVisit(player);
    await player.page.getByRole('button', { name: 'Leave voice' }).click();
    await player.page.getByRole('button', { name: JOIN_VOICE }).waitFor();
  }

  /** Blocks or unblocks B in A's Players list, and returns when it was pressed. Null when it was so already. */
  async function _setBlock(a, b, isWanted) {
    await a.page.getByTestId('game-menu-toggle').click();
    await a.page.getByRole('button', { name: 'Players', exact: true }).click();
    const list = a.page.getByRole('dialog', { name: 'Players' });
    const since = Date.now();
    const block = list.getByRole('button', { name: `Block ${b.name}`, exact: true });
    const unblock = list.getByRole('button', { name: /^Unblock / });
    await block.or(unblock).waitFor();
    let pressed = null;
    if (isWanted && await block.isVisible()) {
      await block.click();
      await a.page.getByRole('alertdialog', { name: `Block ${b.name}?` }).getByRole('button', { name: 'Block', exact: true }).click();
      pressed = await _clickOf(a, 'Block', since);
      blocks.push({ from: pressed, to: null });
      await unblock.waitFor();
    } else if (!isWanted && await unblock.isVisible()) {
      await unblock.click();
      pressed = await _clickOf(a, /^Unblock /, since);
      blocks.at(-1).to = pressed;
      await block.waitFor();
    }
    await list.getByRole('button', { name: 'Close' }).click();
    return pressed;
  }

  async function _joinOrRetry(player) {
    try {
      return await _join(player);
    } catch (error) {
      if (stopped) throw error;
      _say(`  Once more, because ${await _why(error)}`);
      _endVisit(player);
      return _join(player);
    }
  }

  /** Brings the call to where a case starts, also after one that failed. */
  async function _prepare({ inCall, out = [], isBlocked }) {
    const [a, b] = players;
    for (const player of out) if (await _isIn(player)) await _leave(player);
    if (isBlocked !== undefined) await _setBlock(a, b, isBlocked);
    for (const player of inCall) if (!await _isIn(player)) await _joinOrRetry(player);
  }

  // ── What the browsers received ────────────────────────────────────────────

  const _byLetter = (byId) => Object.fromEntries(Object.entries(byId).map(([id, value]) => [players.find((player) => player.id === id)?.letter ?? 'someone', value]));

  function _serverLetter(server) {
    if (!servers.includes(server)) servers.push(server);
    return `server ${'STUVWXYZ'[servers.indexOf(server)] ?? 'other'}`;
  }

  async function _collect() {
    await Promise.all(players.map(async (player) => {
      const drained = await Promise.race([
        player.page.evaluate(() => window.meter.drain()),
        sleep(PAGE_LIMIT_MS).then(() => { throw new Error(`${player.letter}'s page did not answer for ${PAGE_LIMIT_MS} ms`); }),
      ]);
      const samples = drained.samples.map((sample) => ({ ...sample, audio: _byLetter(sample.audio) }));
      const stats = drained.stats.map((row) => ({ ...row, tracks: _byLetter(row.tracks) }));
      const events = drained.events.map((event) => ({
        ...event,
        ...(event.server && { server: _serverLetter(event.server) }),
        ...(event.kind === 'state' && { value: { ...event.value, others: _byLetter(event.value.others) } }),
      }));
      player.samples.push(...samples);
      player.stats.push(...stats);
      player.events.push(...events);
      for (const event of events) _keep({ page: player.letter, ...event });
      if (samples.length > 0) _keep({ page: player.letter, samples, stats });
      // The app can end a call by itself. The end of the visit before can still be among these events.
      const end = events.find(({ at, kind, value }) => at >= player.visits.at(-1)?.from && (kind === 'left-meeting' || kind === 'error' || value === LEFT_VOICE));
      if (end) _endVisit(player, end.at);
    }));
  }

  async function _gather() {
    if (stopped) throw new Error(stopped);
    await _collect();
  }

  async function _clickOf(player, name, since) {
    await _gather();
    const click = player.events.findLast(({ at, kind, button }) => kind === 'click' && at >= since && (name instanceof RegExp ? name.test(button) : name === button));
    return click?.at ?? since;
  }

  async function _until(test, limitMs) {
    const end = Date.now() + limitMs;
    for (;;) {
      await _gather();
      if (test()) return true;
      if (Date.now() >= end) return false;
      await sleep(100);
    }
  }

  // ── Cases ─────────────────────────────────────────────────────────────────

  const _dropouts = (at, to) => gapsOf(players, blocks, to).filter((gap) => gap.from + gap.ms > at);
  const _seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;

  /**
   * `start` does what the case is about and returns its time. `apart` says that A and B must not hear each other, and
   * `isJoin` that this holds from that time on, because both limits have to be there at the join.
   */
  async function _case(name, title, { prepare, start, holdMs = HOLD_MS, apart = false, isJoin = false }) {
    const [a, , c] = players;
    try {
      await _prepare(prepare);
      const at = await start();
      const _isRight = ([listener, speaker]) => {
        if (apart && ![listener, speaker].includes(c)) return receivedAt(listener, speaker, Date.now() - 400).length === 0;
        return playedAt(listener, speaker, Date.now() - 400).length > 2;
      };
      const _hasLeft = () => a.events.some((event) => event.kind === 'message' && event.at >= at && event.value === LEFT_VOICE);
      const isSettled = await _until(() => _hasLeft() || pairsOf(players).every(_isRight), SETTLE_LIMIT_MS);
      const holdFrom = Date.now();
      await sleep(holdMs);
      const to = Date.now();
      await _gather();

      const { problems, received, times } = judge(players, { at, holdFrom, to, apart, isJoin, leftVoice: LEFT_VOICE });
      if (!isSettled) problems.unshift(`not settled after ${SETTLE_LIMIT_MS} ms`);
      const dropouts = _dropouts(at, to).map(({ listener, speaker, from, ms }) => `${listener.letter} did not hear ${speaker.letter} from ${from - at} ms for ${ms} ms`);
      cases.push({ name, at, to });
      if (problems.length > 0) failures++;
      _say(`${name} ${problems.length > 0 ? `FAIL (${problems.join('; ')})` : 'PASS'}: ${title} | ${received.join(' | ')}${times.length > 0 ? ` | ${times.join(', ')}` : ''} | dropouts: ${dropouts.join(', ') || 'none'}`);
    } catch (error) {
      if (stopped) throw new Error(stopped, { cause: error });
      failures++;
      _say(`${name} FAIL: ${title} | the script could not finish it: ${await _why(error)}`);
    }
  }

  /** Every gap of the call, and what the numbers say about each. */
  function _explainGaps() {
    const first = Math.min(...players.flatMap(({ visits }) => visits.map(({ from }) => from)));
    if (first === Infinity) return;
    const gaps = gapsOf(players, blocks, endedAt);
    _say(`Gaps of ${GAP_MS} ms or more between players who should hear each other: ${gaps.length || 'none'}`);
    for (const gap of gaps) {
      const during = cases.find(({ at, to }) => at <= gap.from + gap.ms && gap.from <= to);
      const where = during ? `${during.name}, ${_seconds(gap.from - during.at)} after its start` : 'between two cases';
      _say(`  ${gap.listener.letter} did not hear ${gap.speaker.letter} from ${_seconds(gap.from - first)} for ${gap.ms} ms (${where}): ${explain(gap, players, pings)}`);
    }
    for (const { letter, events } of players) {
      const seen = events.filter(({ kind, value }) => kind === 'network-connection' || (kind === 'topology' && value));
      _say(`Daily's network for ${letter}: ${[...new Set(seen.map((event) => (event.kind === 'topology' ? event.value : nameOf(event))))].join(', ') || 'nothing'}`);
    }
    _say(`Load of this computer: ${loads[0].toFixed(1)} at the start, at most ${Math.max(...loads).toFixed(1)}, with ${os.cpus().length} cores`);
  }

  async function _cases([a, b, c]) {
    const everyone = [a, b, c];
    await _case('Case 1', 'nobody blocked', { prepare: { inCall: [a, b] }, start: () => _joinOrRetry(c) });
    if (pairsOf(players).some(([listener, speaker]) => playedAt(listener, speaker, 0).length === 0)) {
      throw new Error('Someone was never heard without a block, so the other cases would show nothing');
    }
    await _case('Control', `nobody blocked and nothing changes for ${CONTROL_MS / 1000} s`, { prepare: { inCall: everyone }, start: async () => Date.now(), holdMs: CONTROL_MS });
    await _case('Case 2', 'A blocks B in the call', { prepare: { inCall: everyone, isBlocked: false }, start: () => _setBlock(a, b, true), apart: true });
    await _case('Case 3', 'A unblocks B', { prepare: { inCall: everyone, isBlocked: true }, start: () => _setBlock(a, b, false) });
    await _case('Case 4a', 'A blocks B and joins a call B is in at once', {
      prepare: { out: [a], inCall: [b, c], isBlocked: false }, apart: true, isJoin: true,
      start: async () => {
        const blockedAt = await _setBlock(a, b, true);
        const at = await _join(a);
        const toldAt = b.events.find((event) => event.kind === 'state' && event.at >= blockedAt && event.value.mayNotHear.includes(a.id))?.at;
        _say(`  After the press on Block, A pressed Join after ${at - blockedAt} ms, and B got the limit ${toldAt ? `after ${toldAt - blockedAt} ms` : 'later'}`);
        return at;
      },
    });
    await _case('Case 4b', 'A joins a call B is in, with B blocked before', {
      prepare: { out: [a], inCall: [b, c], isBlocked: true }, apart: true, isJoin: true,
      start: async () => {
        const isTold = await _until(() => b.events.findLast(({ kind }) => kind === 'state')?.value.mayNotHear.includes(a.id), SETTLE_LIMIT_MS);
        if (!isTold) _say('  B never got the limit while A was out of the call');
        return _join(a);
      },
    });
    await _case('Case 5', 'B joins after A, with B blocked', { prepare: { out: [b], inCall: [a, c], isBlocked: true }, start: () => _join(b), apart: true, isJoin: true });
  }

  async function _muteWhileBlocked([a, b, c]) {
    await _prepare({ inCall: players, isBlocked: true });
    await a.page.getByRole('button', { name: 'Mute microphone' }).click();
    await sleep(1_500);
    await _gather();
    for (const viewer of [b, c]) {
      const { others } = viewer.events.findLast(({ kind }) => kind === 'state').value;
      _say(`  A muted itself. ${viewer.letter}'s page says of A: ${JSON.stringify(others[a.letter])}`);
    }
  }

  /** What Daily answers for someone who is in the call, has just left it, or is not in it. */
  async function _askDailyAbout([a, b, c]) {
    await _prepare({ inCall: [c] });
    const session = await c.page.evaluate(() => window.meter.sessionId());
    const at = Date.now();
    _say(`  stopVoice for C, who is in the call: ${await _ask('stopVoice', c.id)}`);
    const _end = () => c.events.find((event) => event.at >= at && ['left-meeting', 'error'].includes(event.kind));
    await _until(_end, SETTLE_LIMIT_MS);
    _say(`  C's page got after ${_end()?.at - at} ms: ${JSON.stringify(_end() ?? null)}`);
    _say(`  A new limit for the session that C just left: ${await _ask('limitSession', session) ?? 'taken'}`);
    _say(`  stopVoice for C, who is not in the call: ${await _ask('stopVoice', c.id)}`);
    await sleep(500);
    await _gather();
    _say(`  C's app says: ${c.events.findLast(({ kind }) => kind === 'message')?.value}`);
    for (const listener of [a, b]) _say(`  ${listener.letter} last heard C after ${playedAt(listener, c, 0).at(-1) - at} ms`);
  }

  // ── The end ───────────────────────────────────────────────────────────────

  /** Everyone out and the room deleted, whatever happened before. After a stop it runs again, for what was still starting. */
  function _endCall() {
    hasEnded = Promise.resolve(hasEnded).then(async () => {
      endedAt ??= Date.now();
      await _collect().catch(() => {});
      await Promise.race([sleep(5_000), Promise.all(players.map(async (player) => {
        if (player.page && await _isIn(player)) await _leave(player);
      })).catch(() => {})]);
      await Promise.all(players.map((player) => player.browser?.close().catch(() => {})));
      for (const player of players) _endVisit(player);
      if (players.length === 3 && !stopped) _say(`  stopVoice for C, when nobody is in the call: ${await _ask('stopVoice', players[2].id)}`);
      const isDeleted = await _ask('deleteRoom');
      if (isDeleted !== true) failures++;
      _say(`The room is deleted: ${isDeleted}`);
    });
    return hasEnded;
  }

  async function _stop(reason) {
    if (stopped || hasEnded) return;
    stopped = reason;
    failures++;
    _say(`Stopped: ${reason}`);
    await _endCall();
  }

  async function _countMinutes() {
    const own = players.map(({ letter, visits }) => [letter, visits.reduce((sum, { from, to }) => sum + (to - from) / 1000, 0)]);
    const _minutes = (seconds) => (seconds.reduce((sum, [, count]) => sum + count, 0) / 60).toFixed(2);
    _say(`Minutes used, from the press on Join to the press on Leave: ${_minutes(own)} (${own.map(([letter, seconds]) => `${letter} ${seconds.toFixed(0)} s`).join(', ')})`);
    if (players.every(({ visits }) => visits.length === 0)) return;
    const joins = players.flatMap(({ visits }) => visits).length;
    let count;
    for (const pause of standin ? [0] : [5_000, 15_000, 30_000, 30_000]) {
      await sleep(pause);
      count = await _ask('countVisits');
      if (count.isOver && count.visits.length >= joins) break;
    }
    const visits = (count.visits ?? []).map(({ playerId, duration }) => [_named(playerId), duration]);
    _say(`Minutes used by Daily's count: ${_minutes(visits)} (${visits.map(([letter, seconds]) => `${letter} ${seconds} s`).join(', ')})${count.isOver ? '' : ', not final'}`);
  }

  async function _cleanUp() {
    const ids = players.map(({ id }) => id);
    await db.from('voice_windows').delete().in('account_id', ids);
    if (roomCode) await db.from('rooms').delete().eq('code', roomCode);
    for (const id of ids) await db.auth.admin.deleteUser(id);
    clearInterval(loadTimer);
    for (const child of [...helpers, backend]) child.kill();
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => void _stop(signal));

  try {
    if (!await _waitFor(`${backendUrl}/health`)) throw new Error(`The backend did not start. See ${path.join(OUT, 'backend.log')}`);
    if (Object.values(pings).some((answers) => answers.length === 0)) throw new Error('The router or the outside host does not answer pings');
    for (const letter of Object.keys(TONES)) {
      if (stopped) throw new Error(stopped);
      await _signIn(letter);
    }
    if (stopped) throw new Error(stopped);
    await _startGame(players);
    await _cases(players);
    for (const look of [_muteWhileBlocked, _askDailyAbout]) {
      try {
        await look(players);
      } catch (error) {
        if (stopped) throw error;
        failures++;
        _say(`  Not finished: ${await _why(error)}`);
      }
    }
  } catch (error) {
    if (!stopped) failures++;
    _say(`Ended early: ${await _why(error)}`);
  } finally {
    await _endCall();
    _explainGaps();
    await _countMinutes();
    await _cleanUp();
    _say(`${failures === 0 ? 'Everything passed' : `${failures} failed`}. Raw data: ${rawFile}`);
  }
  return failures;
}

/** Ten seconds of one steady tone. */
function _wav(hertz) {
  const [rate, count] = [48_000, 480_000];
  const file = Buffer.alloc(44 + count * 2);
  file.write('RIFF', 0);
  file.writeUInt32LE(36 + count * 2, 4);
  file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write('data', 36);
  file.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) file.writeInt16LE(Math.round(8_191 * Math.sin(2 * Math.PI * hertz * i / rate)), 44 + i * 2);
  return file;
}

const _answers = (url) => fetch(url).then(() => true, () => false);

async function _waitFor(url) {
  for (let tries = 0; tries < 60; tries++) {
    if (await _answers(url)) return true;
    await sleep(500);
  }
  return false;
}

if (import.meta.main) process.exit(await run() === 0 ? 0 : 1);

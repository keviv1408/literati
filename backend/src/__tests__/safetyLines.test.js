'use strict';

jest.mock('../lib/tauntVoice', () => ({ generateTaunt: jest.fn() }));

const http = require('node:http');
const { setImmediate: flush } = require('node:timers/promises');
const express = require('express');
const request = require('supertest');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');

const ANA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const CLIPS = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'].map((start) => `${start}-1111-4111-8111-111111111111`);
const LINE = 'Nice try';
const GOOD_LINE = 'Good one';
const REFUSED_TEXT = 'fuck you';
const CODE = 'LINES2';
const GENERATION = 'eeeeeeee-1111-4111-8111-111111111111';
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION, answeredAt: new Date().toISOString() };
const LINES_OFF = { ...ADULT, restrictions: [{ id: 'r1', kind: 'lines', expiresAt: null }] };
const SUSPENDED = { ...ADULT, restrictions: [{ id: 'r2', kind: 'suspended', expiresAt: null }] };
const NO_LINES = [['a teen', TEEN], ['someone who has not answered', {}], ['someone whose lines are off', LINES_OFF], ['someone suspended', SUSPENDED]];

let bucket, db, generateTaunt, guests, handler, policy;

// One port for the whole file. With a new port for each request, some requests reach the server of another suite.
const app = http.createServer((req, res) => handler(req, res));
beforeAll((done) => { app.listen(0, '127.0.0.1', done); });
afterAll((done) => { app.close(done); });

const _path = (clip) => `${BEN}/${clip}.wav`;
const _url = (path) => `https://media.example/custom-taunts/${path}`;
const _saved = (text, clip, slot = 0) => ({ user_id: BEN, avatar_id: 'avatar-1', outcome: 'given', slot, text, audio_path: _path(clip) });

function _isSlot(line, { p_user_id, p_avatar_id, p_outcome, p_slot }) {
  return line.user_id === p_user_id && line.avatar_id === p_avatar_id && line.outcome === p_outcome && line.slot === p_slot;
}

/** Saves lines the way the real database functions do. */
async function _call(name, args) {
  const remaining = 10 - db.used;
  switch (name) {
    case 'player_safety':
      if (db.failing) return { data: null, error: { message: 'down' } };
      return { data: Object.fromEntries(args.p_player_ids.map((id) => [id, { ...NOTHING_SAVED, ...db.safety[id] }])), error: null };
    case 'begin_taunt_save': {
      const old = db.lines.find((line) => _isSlot(line, args));
      if (!args.p_text) {
        db.cleared += 1;
        db.lines = db.lines.filter((line) => line !== old);
        return { data: { status: 'cleared', slot: args.p_slot, remaining, previous_path: old?.audio_path }, error: null };
      }
      if (old?.text === args.p_text) return { data: { status: 'unchanged', slot: old.slot, remaining, previous_path: old.audio_path }, error: null };
      return { data: { status: 'reserved', budget_reserved: true, slot: Math.max(args.p_slot, 0) }, error: null };
    }
    case 'complete_taunt_save':
      await db.duringComplete?.();
      db.used += 1;
      db.lines = [...db.lines.filter((line) => !_isSlot(line, args)), {
        user_id: args.p_user_id, avatar_id: args.p_avatar_id, outcome: args.p_outcome, slot: args.p_slot, text: args.p_text, audio_path: args.p_audio_path,
      }];
      return { data: { status: 'saved', remaining: remaining - 1 }, error: null };
    case 'reward_progress':
      if (!db.duringReward) return { data: null, error: { message: 'down' } };
      await db.duringReward();
      return { data: { owned: ['avatar-16'] }, error: null };
    case 'capture_game_taunts':
      await db.duringCapture?.();
      db.snapshots = [{ room_id: args.p_room_id, generation: args.p_generation, recordings: args.p_recordings }];
      return { data: args.p_recordings, error: null };
    default:
      return { data: true, error: null };
  }
}

function _from(table) {
  let rows = {
    user_avatar_taunts: db.lines,
    user_taunt_monthly_usage: [{ user_id: BEN, generation_month: new Date().toISOString(), generation_count: db.used }],
    user_profiles: [{ id: BEN, avatar_id: 'avatar-1' }],
    game_taunt_snapshots: db.snapshots,
    removed_lines: db.removed,
  }[table] ?? [];
  let change;
  const query = {
    update: (values) => { change = values; return query; },
    eq: (column, value) => { rows = rows.filter((row) => row[column] === value); return query; },
    in: (column, values) => { rows = rows.filter((row) => values.includes(row[column])); return query; },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (resolve, reject) => {
      if (table === 'user_avatar_taunts') db.duringRead?.();
      if (table === 'removed_lines' && db.removedFail) return Promise.resolve({ data: null, error: { code: '57P03', message: 'down' } }).then(resolve, reject);
      if (change) for (const row of rows) Object.assign(row, change);
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    },
  };
  for (const method of ['select', 'or', 'lt', 'limit', 'order', 'range', 'abortSignal']) query[method] = () => query;
  return query;
}

const _calls = () => db.rpc.mock.calls.map(([name]) => name);

function _send(method, path, body, token = 'ben') {
  const call = request(app)[method](`/api/taunts/me${path}`).set('Authorization', `Bearer ${token}`);
  return body ? call.send(body) : call;
}

const _add = (text, avatarId = 'avatar-1') => _send('post', '/given', { text, avatarId });
const _put = (text, avatarId = 'avatar-1') => _send('put', '/given/0', { text, avatarId });
const _forgetPolicies = () => policy.dropIdlePolicies(new Set());
const _editor = async (query = '?avatarId=avatar-1') => (await _send('get', query)).body;

function _expectNothingSpent() {
  expect(_calls().filter((name) => name !== 'player_safety')).toEqual([]);
  expect(generateTaunt).not.toHaveBeenCalled();
  expect(bucket.upload).not.toHaveBeenCalled();
  expect(bucket.remove).not.toHaveBeenCalled();
}

/** What a moderator's action, and the reload that follows it, leave behind. */
async function _removeLine(text, clip) {
  const { avatar_id = null, outcome = null, slot = null } = db.lines.find((line) => line.audio_path === _path(clip)) ?? {};
  db.removed.push({ user_id: BEN, avatar_id, outcome, slot });
  db.lines = db.lines.filter((line) => line.audio_path !== _path(clip));
  db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: clip, textKey: textKey(text) }] };
  await policy.loadPolicies(db, [{ playerId: BEN }]);
}

beforeEach(() => {
  jest.resetModules();
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  bucket = {
    getPublicUrl: (path) => ({ data: { publicUrl: _url(path) } }),
    upload: jest.fn().mockResolvedValue({ error: null }),
    remove: jest.fn().mockResolvedValue({ data: [], error: null }),
  };
  db = {
    safety: { [ANA]: ADULT, [BEN]: ADULT }, lines: [], removed: [], used: 2, cleared: 0, snapshots: [], failing: false,
    auth: { getUser: async (token) => {
      const id = { ana: ANA, ben: BEN }[token];
      return id ? { data: { user: { id, user_metadata: {} } }, error: null } : { data: {}, error: { status: 401 } };
    } },
    rpc: jest.fn((name, args) => {
      const reply = _call(name, args);
      return Object.assign(reply, { abortSignal: () => reply });
    }),
    from: jest.fn(_from),
    storage: { from: () => bucket },
  };
  require('../db/supabase')._setSupabaseClient(db);
  policy = require('../safety/policy');
  policy._setTestDefault(null);
  guests = require('../sessions/guestSessionStore');
  ({ generateTaunt } = require('../lib/tauntVoice'));
  generateTaunt.mockResolvedValue(Buffer.from('wav'));
  handler = express();
  handler.use(express.json());
  handler.use('/api/taunts', require('../routes/taunts'));
});

afterEach(() => {
  guests.stopCleanupTimer();
  jest.restoreAllMocks();
});

describe('saving a line', () => {
  it('works for an adult who is in no room, and checks the player of the token', async () => {
    db.safety[ANA] = TEEN;
    const res = await _send('post', '/given', { text: LINE, avatarId: 'avatar-1', userId: ANA });
    expect(res.status).toBe(200);
    expect(res.body.slot).toEqual({
      outcome: 'given', slot: 0, text: LINE, avatarId: 'avatar-1', audioUrl: _url(db.lines[0].audio_path), remaining: 7, resetAt: expect.any(String),
    });
    expect(db.rpc.mock.calls[0]).toEqual(['player_safety', { p_player_ids: [BEN] }]);
    expect(bucket.upload).toHaveBeenCalledWith(db.lines[0].audio_path, expect.anything(), expect.objectContaining({ cacheControl: '300' }));
  });

  it('waits for the safety check, and saves nothing when that fails', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    db.failing = true;
    const res = await _put(GOOD_LINE);
    expect([res.status, res.body.code]).toEqual([503, 'safety_unavailable']);
    _expectNothingSpent();
    expect(db.lines).toEqual([_saved(LINE, CLIPS[0])]);
  });

  it.each(['post', 'put'])('with a refused text costs nothing and leaves the old line alone (%s)', async (method) => {
    db.lines = [_saved(LINE, CLIPS[0])];
    const before = await _editor();
    const res = await (method === 'post' ? _add(REFUSED_TEXT) : _put(` ${REFUSED_TEXT} `));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: "You can't use that line. Try something else.", code: 'text_refused' });
    _expectNothingSpent();
    expect(await _editor()).toEqual(before);
    expect(before).toMatchObject({ remaining: 8, slots: [{ text: LINE, audioUrl: _url(_path(CLIPS[0])) }] });
  });

  it('keeps its 12 tries an hour through 13 refused texts', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    for (let i = 0; i < 13; i++) expect((await _add(REFUSED_TEXT)).status).toBe(422);
    for (let i = 0; i < 12; i++) expect((await _put(LINE)).status).toBe(200);
    const limited = await _put(LINE);
    expect([limited.status, limited.body.code]).toEqual([429, 'save_rate_limited']);
  });

  it('allows 30 refused texts an hour for each account, and good ones after that', async () => {
    for (let i = 0; i < 30; i++) expect((await _add(REFUSED_TEXT)).body.code).toBe('text_refused');
    const limited = await _add(REFUSED_TEXT);
    expect([limited.status, limited.body.code]).toEqual([429, 'text_refused_limited']);
    _expectNothingSpent();
    expect((await _send('post', '/given', { text: REFUSED_TEXT, avatarId: 'avatar-1' }, 'ana')).body.code).toBe('text_refused');
    expect((await _add(LINE)).status).toBe(200);
  });

  it.each(NO_LINES)('is off for %s, who can still clear a line after many tries', async (_who, answer) => {
    db.safety[BEN] = answer;
    db.lines = [_saved(LINE, CLIPS[0])];
    for (let i = 0; i < 13; i++) {
      const res = await _put(GOOD_LINE);
      expect([res.status, res.body.code]).toEqual([403, 'lines_off']);
    }
    _expectNothingSpent();
    expect((await _put('')).status).toBe(200);
    expect(db.lines).toEqual([]);
  });

  it('works for a reward character when memory forgets its owner during that check', async () => {
    db.duringReward = _forgetPolicies;
    const res = await _add(GOOD_LINE, 'avatar-16');
    expect(res.body).not.toHaveProperty('code');
    expect(res.status).toBe(200);
  });

  it('with the same text again returns the clip it has', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    const res = await _put(LINE);
    expect(res.body.slot).toMatchObject({ slot: 0, text: LINE, audioUrl: _url(_path(CLIPS[0])), remaining: 8 });
    expect(res.body.slot).not.toHaveProperty('hidden');
    expect(generateTaunt).not.toHaveBeenCalled();
  });

  it.each([LINE, 'nice   TRY', 'N i c e  t r y!'])('refuses a removed text, also written as "%s"', async (text) => {
    db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: CLIPS[0], textKey: textKey(LINE) }] };
    const res = await _add(text);
    expect([res.status, res.body.code]).toEqual([422, 'text_refused']);
    _expectNothingSpent();
  });

  it('gives the reservation back when the recording fails', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    generateTaunt.mockRejectedValue(Object.assign(new Error('Failed'), { statusCode: 502 }));
    expect((await _put(GOOD_LINE)).status).toBe(502);
    expect(_calls()).toEqual(['player_safety', 'begin_taunt_save', 'cancel_taunt_save']);
    expect(await _editor()).toMatchObject({ remaining: 8, slots: [{ text: LINE }] });
  });
});

describe('a line that is being recorded', () => {
  function _whileRecording(change) {
    generateTaunt.mockImplementation(async () => {
      await change();
      return Buffer.from('wav');
    });
  }

  function _expectNothingStored() {
    expect(_calls().slice(-1)).toEqual(['cancel_taunt_save']);
    expect(_calls()).not.toContain('complete_taunt_save');
    expect(bucket.remove.mock.calls).toEqual([[[bucket.upload.mock.calls[0][0]]]]);
    expect(db.used).toBe(2);
  }

  it.each([
    ['its text is removed', () => _removeLine(LINE, CLIPS[0]), 422, 'text_refused'],
    ['its text is removed and memory forgets the player', async () => { await _removeLine(LINE, CLIPS[0]); _forgetPolicies(); }, 422, 'text_refused'],
    ['lines are turned off for its owner', async () => { db.safety[BEN] = LINES_OFF; await policy.loadPolicies(db, [{ playerId: BEN }]); }, 403, 'lines_off'],
    ['the safety check is lost and fails', () => { _forgetPolicies(); db.failing = true; }, 503, 'safety_unavailable'],
  ])('is not stored when %s', async (_what, change, status, code) => {
    db.lines = [_saved(LINE, CLIPS[0])];
    _whileRecording(change);
    const res = await _add(LINE, 'avatar-2');
    expect([res.status, res.body.code]).toEqual([status, code]);
    _expectNothingStored();
    expect(db.lines.filter((line) => line.avatar_id === 'avatar-2')).toEqual([]);
  });

  it('is stored when memory only forgets its owner', async () => {
    _whileRecording(_forgetPolicies);
    const res = await _add(LINE);
    expect(res.status).toBe(200);
    expect(res.body.slot.audioUrl).toBe(_url(db.lines[0].audio_path));
  });
});

describe('clearing a line', () => {
  it('works after 12 saves in an hour', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    for (let i = 0; i < 12; i++) expect((await _put(LINE)).status).toBe(200);
    expect((await _put(LINE)).body.code).toBe('save_rate_limited');
    expect((await _put('')).status).toBe(200);
    expect(db.lines).toEqual([]);
  });

  it('uses up none of the 12 saves', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    for (let i = 0; i < 13; i++) expect((await _put('')).status).toBe(200);
    expect(db.cleared).toBe(13);
    db.lines = [_saved(LINE, CLIPS[0])];
    for (let i = 0; i < 12; i++) expect((await _put(LINE)).status).toBe(200);
    expect((await _put(LINE)).body.code).toBe('save_rate_limited');
  });

  it.each([
    ['a new line without text', () => _add(' ')],
    ['a missing text', () => _put(undefined)],
    ['a text that is a number', () => _put(12)],
    ['a text that is too long', () => _put('x'.repeat(31))],
  ])('is not what %s does, which counts as a save', async (_what, send) => {
    for (let i = 0; i < 12; i++) expect((await send()).status).toBe(400);
    expect((await send()).body.code).toBe('save_rate_limited');
    expect((await _put('')).status).toBe(200);
  });

  it('works for a reward character when its progress cannot be read', async () => {
    const res = await _put('', 'avatar-13');
    expect(res.status).toBe(200);
    expect(_calls()).toEqual(['begin_taunt_save']);
  });

  it.each([
    ['without a safety check', () => { db.failing = true; }],
    ['when its text is refused now', () => { db.lines[0].text = REFUSED_TEXT; }],
    ['when its text was removed', () => { db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: CLIPS[1], textKey: textKey(LINE) }] }; }],
  ])('works %s', async (_when, arrange) => {
    db.lines = [_saved(LINE, CLIPS[0])];
    arrange();
    const res = await _put('  ');
    expect(res.status).toBe(200);
    expect(res.body.slot).toEqual({ outcome: 'given', slot: 0, text: '', avatarId: null, audioUrl: null, remaining: 8, resetAt: expect.any(String) });
    expect(_calls()).toEqual(['begin_taunt_save']);
    expect(db.lines).toEqual([]);
  });
});

describe('the notice for a removed line', () => {
  const NOTICE = { outcome: 'given', slot: 0, text: '', avatarId: 'avatar-1', audioUrl: null, hidden: true, remaining: 8, resetAt: expect.any(String) };
  const _place = (changes) => ({ user_id: BEN, avatar_id: 'avatar-1', outcome: 'given', slot: 0, ...changes });

  beforeEach(() => { db.lines = [_saved(LINE, CLIPS[0])]; });

  it('is in the place the line had, for that character and its owner only', async () => {
    db.lines.push(_saved(GOOD_LINE, CLIPS[1], 1));
    await _removeLine(LINE, CLIPS[0]);
    const { slots, remaining } = await _editor();
    expect(slots).toEqual([NOTICE, expect.objectContaining({ slot: 1, text: GOOD_LINE, audioUrl: _url(_path(CLIPS[1])) })]);
    expect(remaining).toBe(8);
    expect((await _editor('?avatarId=avatar-2')).slots).toEqual([]);
    expect((await _send('get', '?avatarId=avatar-1', undefined, 'ana')).body.slots).toEqual([]);
  });

  it('is not there when the player had already deleted the line', async () => {
    await _put('');
    await _removeLine(LINE, CLIPS[0]);
    expect((await _editor()).slots).toEqual([]);
  });

  it('goes away for good with Remove, while the text stays refused', async () => {
    await _removeLine(LINE, CLIPS[0]);
    const others = [_place({ user_id: ANA }), _place({ avatar_id: 'avatar-2' }), _place({ outcome: 'denied' }), _place({ slot: 1 })];
    db.removed.push(...structuredClone(others));
    const res = await _put('');
    expect(res.status).toBe(200);
    expect(res.body.slot).toEqual({ ...NOTICE, avatarId: null, hidden: undefined });
    expect(db.removed).toEqual([_place({ avatar_id: null, outcome: null, slot: null }), ...others]);
    expect((await _editor()).slots).toMatchObject([{ outcome: 'denied', slot: 0 }, { outcome: 'given', slot: 1 }]);
    expect((await _add(LINE)).body.code).toBe('text_refused');
  });

  it('goes away without a safety check', async () => {
    await _removeLine(LINE, CLIPS[0]);
    db.rpc.mockClear();
    db.failing = true;
    expect((await _put('')).status).toBe(200);
    expect(_calls()).toEqual(['begin_taunt_save']);
    db.failing = false;
    expect((await _editor()).slots).toEqual([]);
  });

  it('stays when Remove could not store it, and Remove works again later', async () => {
    await _removeLine(LINE, CLIPS[0]);
    db.removedFail = true;
    expect((await _put('')).status).toBe(503);
    expect((await _send('get', '?avatarId=avatar-1')).status).toBe(503);
    db.removedFail = false;
    expect((await _editor()).slots).toEqual([NOTICE]);
    expect((await _put('')).status).toBe(200);
    expect((await _editor()).slots).toEqual([]);
  });

  it('cannot make Remove fail for a line that is deleted already', async () => {
    db.removedFail = true;
    const res = await _put('');
    expect(res.status).toBe(200);
    expect(res.body.slot).toMatchObject({ text: '', audioUrl: null });
    expect(db.lines).toEqual([]);
    expect(console.error.mock.calls).toEqual([['[taunts] Could not dismiss a notice:', '57P03']]);
  });

  it('gives way to a line saved in the same place, and does not come back after it', async () => {
    await _removeLine(LINE, CLIPS[0]);
    expect((await _put(GOOD_LINE)).status).toBe(200);
    expect((await _editor()).slots).toMatchObject([{ slot: 0, text: GOOD_LINE, audioUrl: expect.any(String) }]);
    await _put('');
    expect((await _editor()).slots).toEqual([]);
  });

  it('is there once when two lines were removed from the same place', async () => {
    await _removeLine(LINE, CLIPS[0]);
    db.lines = [_saved(GOOD_LINE, CLIPS[1])];
    await _removeLine(GOOD_LINE, CLIPS[1]);
    expect((await _editor()).slots).toEqual([NOTICE]);
    await _put('');
    expect((await _editor()).slots).toEqual([]);
  });
});

describe('the editor', () => {
  it('shows which saved lines were removed or are refused now, without their clips', async () => {
    db.lines = [LINE, GOOD_LINE, REFUSED_TEXT, 'Not today'].map((text, slot) => _saved(text, CLIPS[slot], slot));
    db.safety[BEN] = { ...ADULT, removedLines: [
      { lineId: CLIPS[0], textKey: 'other' }, { lineId: GENERATION, textKey: textKey('Not today') },
    ] };
    const { slots } = await _editor();
    expect(slots.map(({ text, audioUrl, hidden }) => ({ text, audioUrl, hidden }))).toEqual([
      { text: LINE, audioUrl: null, hidden: true },
      { text: GOOD_LINE, audioUrl: _url(_path(CLIPS[1])) },
      { text: REFUSED_TEXT, audioUrl: null, hidden: true },
      { text: 'Not today', audioUrl: null, hidden: true },
    ]);
    expect(slots[1]).not.toHaveProperty('hidden');
  });

  it('hides a removed line also when memory forgets its owner in between', async () => {
    db.lines = [_saved(LINE, CLIPS[1])];
    db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: CLIPS[0], textKey: textKey(LINE) }] };
    db.duringRead = _forgetPolicies;
    expect((await _editor()).slots).toMatchObject([{ text: LINE, audioUrl: null, hidden: true }]);
  });

  it('gives an older page its four slots, also when a line was removed', async () => {
    db.lines = [_saved(LINE, CLIPS[0], 1)];
    await _removeLine(LINE, CLIPS[0]);
    const { slots } = await _editor('');
    expect(slots.map(({ outcome, slot, text, audioUrl }) => [outcome, slot, text, audioUrl])).toEqual([
      ['given', 0, '', null], ['given', 1, '', null], ['denied', 0, '', null], ['denied', 1, '', null],
    ]);
  });

  it('gives an older page its four slots, with a hidden one among empty ones', async () => {
    db.lines = [_saved(REFUSED_TEXT, CLIPS[0], 1)];
    const { slots } = await _editor('');
    expect(slots.map(({ hidden, audioUrl }) => [hidden, audioUrl])).toEqual([[undefined, null], [true, null], [undefined, null], [undefined, null]]);
  });

  it('lets someone whose lines are off see what they have', async () => {
    db.safety[BEN] = LINES_OFF;
    db.lines = [_saved(LINE, CLIPS[0])];
    const { slots } = await _editor();
    expect(slots[0]).toMatchObject({ text: LINE, audioUrl: _url(_path(CLIPS[0])) });
    expect(slots[0]).not.toHaveProperty('hidden');
  });

  it('shows no lines before the safety check has succeeded', async () => {
    db.failing = true;
    const res = await _send('get', '?avatarId=avatar-1');
    expect([res.status, res.body.code]).toEqual([503, 'safety_unavailable']);
  });
});

describe('at a table', () => {
  let frames, game, server, states, store;

  const _seats = (avatarId) => [ANA, BEN, 'bot-2', 'bot-3', 'bot-4', 'bot-5'].map((playerId, seatIndex) => ({
    playerId, seatIndex, teamId: 1 + seatIndex % 2, displayName: `Player ${seatIndex}`, isGuest: false,
    isBot: seatIndex > 1, avatarId: seatIndex > 1 ? null : avatarId,
  }));

  /** Ana watches the table. Every frame she gets stays in `frames`. */
  function _watch() {
    const socket = { readyState: 1, send: (frame) => frames.push(frame) };
    store.registerConnection(CODE, ANA, socket);
    require('../game/gameBroadcast').sendGameInit(game, ANA, socket);
  }

  async function _start(avatarId = 'avatar-1') {
    await policy.loadPolicies(db, [{ playerId: ANA }, { playerId: BEN }]);
    game = await server.startGame({
      roomCode: CODE, roomId: 'room-lines', generation: GENERATION, variant: 'remove_7s', playerCount: 6, seats: _seats(avatarId),
    }, db);
    _watch();
    await flush();
  }

  const _isSeen = (text) => frames.some((frame) => frame.includes(text));
  const _isInSavedGame = (text) => JSON.stringify(states.buildPersistedSnapshot(game)).includes(text);

  /** The game comes back after a restart, with the lines in the saved game itself or next to it. */
  async function _restart(place, change) {
    const checkpoint = structuredClone(db.rpc.mock.calls.find(([name]) => name === 'save_game_update')[1].p_checkpoint);
    if (place === 'the saved game') {
      checkpoint.players.find(({ playerId }) => playerId === BEN).customTaunts = db.snapshots[0].recordings[0].customTaunts;
      db.snapshots = [];
    }
    server._clearAllSeatHolds();
    store._clearAll();
    frames = [];
    await change();
    game = server.recoverGame(CODE, 'room-lines', states.readGameSnapshot({
      game_state: checkpoint, game_generation: GENERATION, game_sequence: 0, checkpoint_sequence: 0, game_updates: [],
    }), undefined, db);
    _watch();
    await flush();
    server.broadcastStateUpdate(game);
  }

  beforeEach(() => {
    frames = [];
    store = require('../game/gameStore');
    states = require('../game/gameState');
    server = require('../game/gameSocketServer');
  });

  afterEach(() => {
    server.cancelTurnTimer(CODE);
    server.cancelBotTimer(CODE);
    server._clearAllSeatHolds();
    store._clearAll();
  });

  it('loads only the lines that may be seen', async () => {
    db.lines = [LINE, GOOD_LINE, REFUSED_TEXT].map((text, slot) => _saved(text, CLIPS[slot], slot));
    db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: CLIPS[0], textKey: 'other' }] };
    await _start();
    expect(db.snapshots[0].recordings).toEqual([{ playerId: BEN, avatarId: 'avatar-1', customTaunts: {
      given: [{ text: GOOD_LINE, avatarId: 'avatar-1', audioUrl: _url(_path(CLIPS[1])) }], denied: [],
    } }]);
    expect(_isSeen(GOOD_LINE)).toBe(true);
    expect([LINE, REFUSED_TEXT, CLIPS[0], CLIPS[2]].filter(_isSeen)).toEqual([]);
  });

  it.each(NO_LINES)('asks for no lines of %s', async (_who, answer) => {
    db.lines = [_saved(LINE, CLIPS[0])];
    db.safety[ANA] = db.safety[BEN] = answer;
    await _start();
    expect(db.from).not.toHaveBeenCalledWith('user_avatar_taunts');
    expect(_calls()).not.toContain('capture_game_taunts');
  });

  it('loads no removed line when memory forgets its owner during the read', async () => {
    db.lines = [_saved(LINE, CLIPS[1])];
    db.safety[BEN] = { ...ADULT, removedLines: [{ lineId: CLIPS[0], textKey: textKey(LINE) }] };
    db.duringRead = _forgetPolicies;
    await _start();
    expect(db.from).toHaveBeenCalledWith('user_avatar_taunts');
    expect(db.snapshots).toEqual([]);
  });

  it('loads nothing for a line that was removed before the game', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    await _removeLine(LINE, CLIPS[0]);
    await _start();
    expect(db.from).toHaveBeenCalledWith('user_avatar_taunts');
    expect(db.snapshots).toEqual([]);
    expect(JSON.stringify([frames, states.buildPersistedSnapshot(game)])).not.toContain('customTaunts');
  });

  it('loads no lines when memory forgets their owner and the next check fails', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    db.duringRead = () => { _forgetPolicies(); db.failing = true; };
    await _start();
    expect(db.snapshots).toEqual([]);
  });

  it('shows nothing of a save whose text was removed at the last moment', async () => {
    db.lines = [_saved(LINE, CLIPS[0])];
    db.duringComplete = () => _removeLine(LINE, CLIPS[0]);
    const res = await _add(LINE, 'avatar-2');
    expect(res.body.slot).toMatchObject({ text: LINE, audioUrl: null, hidden: true });
    expect(db.lines).toMatchObject([{ text: LINE, avatar_id: 'avatar-2' }]);

    await _start('avatar-2');
    expect(db.from).toHaveBeenCalledWith('user_avatar_taunts');
    expect(db.snapshots).toEqual([]);
    expect(frames.length).toBeGreaterThan(0);
    expect([LINE, db.lines[0].audio_path].filter(_isSeen)).toEqual([]);
  });

  it('shows nothing of a line that is removed while its game saves it', async () => {
    db.lines = [_saved(LINE, CLIPS[0]), _saved(GOOD_LINE, CLIPS[1], 1)];
    db.duringCapture = () => _removeLine(LINE, CLIPS[0]);
    await _start();
    expect(JSON.stringify(db.snapshots)).toContain(LINE);
    expect(_isSeen(GOOD_LINE)).toBe(true);
    expect([LINE, CLIPS[0]].filter(_isSeen)).toEqual([]);
    expect(_isInSavedGame(GOOD_LINE)).toBe(true);
    expect([LINE, CLIPS[0]].filter(_isInSavedGame)).toEqual([]);
  });

  it.each(['the saved game', 'the lines saved with its deal'])('drops a removed line from %s after a restart', async (place) => {
    db.lines = [_saved(LINE, CLIPS[0]), _saved(GOOD_LINE, CLIPS[1], 1)];
    await _start();
    expect(_isSeen(LINE)).toBe(true);
    await _restart(place, () => _removeLine(LINE, CLIPS[0]));
    expect(_isSeen(GOOD_LINE)).toBe(true);
    expect([LINE, CLIPS[0]].filter(_isSeen)).toEqual([]);
    expect(_isInSavedGame(GOOD_LINE)).toBe(true);
    expect([LINE, CLIPS[0]].filter(_isInSavedGame)).toEqual([]);
  });

  it.each(['the saved game', 'the lines saved with its deal'])('keeps lines that are only off for now in %s', async (place) => {
    db.lines = [_saved(LINE, CLIPS[0])];
    await _start();
    await _restart(place, async () => {
      db.safety[BEN] = LINES_OFF;
      await policy.loadPolicies(db, [{ playerId: BEN }]);
    });
    expect(_isSeen(LINE)).toBe(false);
    expect(_isInSavedGame(LINE)).toBe(true);

    db.safety[BEN] = ADULT;
    await policy.loadPolicies(db, [{ playerId: BEN }]);
    server.broadcastStateUpdate(game);
    expect(_isSeen(LINE)).toBe(true);
  });
});

describe('removeClip', () => {
  const _remove = () => require('../services/customTaunts').removeClip(_path(CLIPS[0]), db);

  it('deletes the clip, also one that is gone already', async () => {
    expect(await _remove()).toBe(true);
    expect(bucket.remove).toHaveBeenCalledWith([_path(CLIPS[0])]);
  });

  it.each([
    ['answers with an error', () => bucket.remove.mockResolvedValue({ data: null, error: new Error('down') })],
    ['cannot be reached', () => bucket.remove.mockRejectedValue(new Error('offline'))],
  ])('says so when Storage %s', async (_how, arrange) => {
    arrange();
    expect(await _remove()).toBe(false);
    expect(console.error).toHaveBeenCalled();
  });
});

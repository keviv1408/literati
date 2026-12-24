'use strict';

const { inspect } = require('node:util');
const { generatedName } = require('../safety/names');
const { RULES_VERSION, TEEN_ANSWER_MS } = require('../safety/rules');
const { textKey } = require('../safety/textRules');

const ANA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-23T09:00:00Z');
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};

let policy;

function answer(ageGroup, answeredAt = NOW, rulesVersion = RULES_VERSION) {
  return { ageGroup, rulesVersion, answeredAt };
}

/** Replies with what was saved when the call began. While `hold` is on, a reply waits in `held`. */
function database(saved = {}) {
  const db = { saved, error: null, hold: false, held: [] };
  db.rpc = jest.fn((_name, { p_player_ids: ids }) => ({
    abortSignal: (signal) => new Promise((resolve) => {
      const data = structuredClone(Object.fromEntries(ids.map((id) => [id, { ...NOTHING_SAVED, ...db.saved[id] }])));
      const reply = () => resolve(db.error ? { data: null, error: db.error } : { data, error: null });
      signal.addEventListener('abort', () => resolve({ data: null, error: signal.reason }), { once: true });
      if (db.hold) db.held.push(reply); else reply();
    }),
  }));
  return db;
}

async function loaded(saved, given) {
  await policy.loadPolicies(database({ [ANA]: saved }), [{ playerId: ANA, answer: given }]);
  return policy.getPolicy(ANA);
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.resetModules();
  policy = require('../safety/policy');
  policy._setTestDefault(null);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('a player nobody loaded', () => {
  it('may do nothing', () => {
    const unknown = policy.getPolicy('unknown');
    expect(policy.seatRefusal(unknown)).toBe('rules_required');
    expect(policy.isAdult(unknown)).toBe(false);
    expect(policy.canUseVoice(unknown)).toBe(false);
    expect(policy.canMakeLines(unknown)).toBe(false);
  });

  it('gets a policy that cannot be changed for others', () => {
    const unknown = policy.getPolicy(ANA);
    expect(() => { unknown.ageGroup = 'adult'; }).toThrow(TypeError);
    unknown.blocked.add(BEN);
    expect(policy.getPolicy(ANA).blocked.size).toBe(0);
  });

  it('stays refused after an answer until the check succeeds', async () => {
    policy.setAnswer(ANA, answer('adult'));
    expect(policy.seatRefusal(policy.getPolicy(ANA))).toBe('rules_required');

    const db = database({ [ANA]: { restrictions: [{ id: 'r1', kind: 'suspended', expiresAt: null }] } });
    db.error = new Error('down');
    await expect(policy.loadPolicies(db, [{ playerId: ANA }])).rejects.toThrow(policy.SafetyUnavailableError);
    expect(policy.seatRefusal(policy.getPolicy(ANA))).toBe('rules_required');

    db.error = null;
    await policy.loadPolicies(db, [{ playerId: ANA }]);
    expect(policy.getPolicy(ANA)).toMatchObject(answer('adult'));
    expect(policy.seatRefusal(policy.getPolicy(ANA))).toBe('suspended');
  });
});

describe('seatRefusal', () => {
  const suspended = { id: 'r1', kind: 'suspended', expiresAt: '2026-12-24T09:00:00+00:00' };

  it('names a suspension first, then the age, then the rules', async () => {
    const child = { ageGroup: 'under_13', rulesVersion: null, answeredAt: '2026-12-01T00:00:00+00:00' };
    expect(policy.seatRefusal(await loaded({ ...child, restrictions: [suspended] }))).toBe('suspended');
    expect(policy.seatRefusal(await loaded(child))).toBe('under_13');
    expect(policy.seatRefusal(await loaded({}))).toBe('rules_required');
    expect(policy.seatRefusal(await loaded({}, answer('adult')))).toBeNull();
  });

  it('lets a suspended player in again when the time is up, without a new load', async () => {
    const held = await loaded({ restrictions: [suspended] }, answer('adult'));
    expect(policy.seatRefusal(held)).toBe('suspended');
    jest.setSystemTime(NOW + DAY_MS + 1);
    expect(policy.seatRefusal(held)).toBeNull();
  });

  it('keeps out a player whose suspension has no end, or one that cannot be read', async () => {
    for (const expiresAt of [null, 'infinity']) {
      const held = await loaded({ restrictions: [{ ...suspended, expiresAt }] }, answer('adult'));
      expect(policy.seatRefusal(held)).toBe('suspended');
      expect(held.restrictions.suspended.expiresAt).toBeNull();
    }
    const unreadable = { ...policy.getPolicy(ANA), restrictions: { suspended: { id: 'r1', expiresAt: NaN } } };
    expect(policy.seatRefusal(unreadable)).toBe('suspended');
  });

  it.each([null, undefined, NaN])('asks a teenager again when the date of their answer is %s', async (answeredAt) => {
    const held = await loaded({}, { ageGroup: '13_to_17', rulesVersion: RULES_VERSION, answeredAt });
    expect(policy.seatRefusal(held)).toBe('rules_required');
  });

  it('asks again after new rules, and a teenager after a year', async () => {
    const oldRules = { ageGroup: 'adult', rulesVersion: RULES_VERSION - 1, answeredAt: '2026-12-20T10:00:00+00:00' };
    expect(policy.seatRefusal(await loaded(oldRules))).toBe('rules_required');
    const teen = await loaded({}, answer('13_to_17', NOW - 364 * DAY_MS));
    expect(policy.seatRefusal(teen)).toBeNull();
    jest.setSystemTime(NOW + 2 * DAY_MS); // The answer is 366 days old.
    expect(policy.seatRefusal(teen)).toBe('rules_required');
    expect(TEEN_ANSWER_MS).toBe(365 * DAY_MS);
  });
});

describe('voice and custom lines', () => {
  const off = (kind, expiresAt = null) => [{ id: 'r1', kind, expiresAt }];

  it.each([
    ['an adult', answer('adult'), [], true, true],
    ['a teenager', answer('13_to_17'), [], false, false],
    ['an adult who agreed to older rules', answer('adult', NOW, RULES_VERSION - 1), [], false, false],
    ['no answer', null, [], false, false],
    ['voice off', answer('adult'), off('voice'), false, true],
    ['lines off', answer('adult'), off('lines'), true, false],
    ['voice off until yesterday', answer('adult'), off('voice', '2026-12-22T09:00:00+00:00'), true, true],
    ['a suspension', answer('adult'), off('suspended'), false, false],
  ])('%s', async (_case, given, restrictions, voice, lines) => {
    const held = await loaded({ restrictions }, given);
    expect([policy.canUseVoice(held), policy.canMakeLines(held)]).toEqual([voice, lines]);
  });
});

describe('publicName', () => {
  const shown = (displayName, held) => policy.publicName({ playerId: ANA, displayName }, held);

  it.each([
    ['an adult', true, answer('adult')],
    ['an adult whose age a finished game no longer holds', true, answer(null)],
    ['a teenager', false, answer('13_to_17')],
    ['a child', false, answer('under_13')],
    ['someone who agreed to older rules', false, answer('adult', NOW, RULES_VERSION - 1)],
    ['someone without an answer', false, null],
  ])('of %s is the typed one: %s, and a picked one is always kept', async (_case, typed, given) => {
    const held = await loaded({}, given);
    expect(shown('Aiko', held)).toBe(typed ? 'Aiko' : generatedName(ANA));
    expect(shown('Quiet Otter 42', held)).toBe('Quiet Otter 42');
  });

  it('hides a removed name, typed or picked, and a refused one', async () => {
    const held = await loaded({ removedNames: [textKey('Aiko'), textKey('Quiet Otter 42')] }, answer('adult'));
    for (const name of ['Aiko', 'A I K O', 'Quiet Otter 42', 'You asshole']) expect(shown(name, held)).toBe(generatedName(ANA));
    expect(shown('Ben', held)).toBe('Ben');
  });
});

describe('loadPolicies', () => {
  it('reads every player in one call, with times in milliseconds', async () => {
    const db = database({
      [ANA]: {
        ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: '2026-12-20T10:00:00.123456+00:00',
        restrictions: [
          { id: 'short', kind: 'voice', expiresAt: '2026-12-24T09:00:00+00:00' },
          { id: 'long', kind: 'voice', expiresAt: null },
        ],
        removedNames: ['bad'], removedLines: [{ lineId: 'line-1', textKey: 'rude' }], blocked: [BEN],
      },
    });
    await policy.loadPolicies(db, [{ playerId: ANA }, { playerId: BEN }]);

    expect(db.rpc.mock.calls).toEqual([['player_safety', { p_player_ids: [ANA, BEN] }]]);
    expect(policy.getPolicy(ANA)).toEqual({
      playerId: ANA, ...answer('adult', Date.parse('2026-12-20T10:00:00.123Z')),
      restrictions: { voice: { id: 'long', expiresAt: null } },
      removedNames: new Set(['bad']), removedLines: new Set(['line-1']), removedLineTexts: new Set(['rude']), blocked: new Set([BEN]),
    });
    expect(policy.getPolicy(BEN)).toMatchObject({ playerId: BEN, ageGroup: null });
  });

  it('leaves out bots and guests without an ID yet, and asks nothing when nobody is left', async () => {
    const db = database();
    const others = [{ playerId: 'bot_1_2' }, { playerId: 'pending_recovery_ab12' }];
    await policy.loadPolicies(db, others);
    expect(db.rpc).not.toHaveBeenCalled();
    await policy.loadPolicies(db, [...others, { playerId: ANA }]);
    expect(db.rpc).toHaveBeenCalledWith('player_safety', { p_player_ids: [ANA] });
  });

  it.each([
    ['fails', (db) => { db.error = { message: 'down' }; }],
    ['throws', (db) => { db.rpc = () => { throw new Error('no network'); }; }],
    ['leaves a player out', (db) => { db.rpc = () => ({ abortSignal: async () => ({ data: {}, error: null }) }); }],
  ])('keeps the old policy when the check %s', async (_case, breakDown) => {
    const before = await loaded({ blocked: [BEN] }, answer('adult'));
    const db = database({ [ANA]: { blocked: [] } });
    breakDown(db);
    await expect(policy.loadPolicies(db, [{ playerId: ANA }]))
      .rejects.toMatchObject({ name: 'SafetyUnavailableError', statusCode: 503, code: 'safety_unavailable' });
    expect(policy.getPolicy(ANA)).toBe(before);
  });

  it.each([
    ['the check', (error) => policy.loadPolicies(Object.assign(database(), { error }), [{ playerId: ANA }])],
    ['another request', (error) => policy.runQuery({ abortSignal: async () => ({ data: null, error }) })],
  ])('logs and passes on only the code when %s fails, because the rest can hold a name', async (_what, run) => {
    const failure = await run({
      code: '23514', message: 'violates "known_name_check": Dandelion', details: 'Failing row contains (Dandelion Typed).', hint: 'Dandelion',
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(policy.SafetyUnavailableError);
    expect(failure.cause).toEqual({ code: '23514' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[safety]'), '23514');
    expect(inspect([failure, console.error.mock.calls], { depth: null })).not.toContain('Dandelion');
  });

  it('says so in the log when there was no answer at all', async () => {
    const db = Object.assign(database(), { error: { code: '', message: 'TypeError: fetch failed' } });
    await expect(policy.loadPolicies(db, [{ playerId: ANA }])).rejects.toThrow(policy.SafetyUnavailableError);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[safety]'), 'no answer');
  });

  it('gives up after three seconds', async () => {
    const before = await loaded({ blocked: [BEN] }, answer('adult'));
    const limit = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const db = database();
    db.hold = true;
    const load = policy.loadPolicies(db, [{ playerId: ANA }]);
    expect(timeout.mock.calls).toEqual([[3000]]);
    limit.abort(new Error('too slow'));
    await expect(load).rejects.toThrow(policy.SafetyUnavailableError);
    expect(policy.getPolicy(ANA)).toBe(before);
  });

  it('takes an account’s answer from the database, also when a moderator clears it', async () => {
    const adult = { ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: '2026-12-20T10:00:00+00:00' };
    expect(await loaded(adult, answer('13_to_17'))).toMatchObject({ ageGroup: 'adult' });
    expect(await loaded({})).toMatchObject({ ageGroup: null, rulesVersion: null, answeredAt: null });
  });

  it('takes a guest’s newest answer, and keeps the last one when none is given', async () => {
    expect(await loaded({}, answer('adult'))).toMatchObject({ ageGroup: 'adult' });
    expect(await loaded({}, null)).toMatchObject({ ageGroup: 'adult' });
    expect(await loaded({})).toMatchObject({ ageGroup: 'adult' });
    expect(await loaded({}, answer('13_to_17', NOW + 1))).toMatchObject({ ageGroup: '13_to_17' });
    expect(await loaded({}, answer('adult'))).toMatchObject({ ageGroup: '13_to_17' });
  });
});

describe.each([['new to the server', false], ['already loaded', true]])('what lands during a slow load for a player %s', (_case, known) => {
  let db;
  let load;

  beforeEach(async () => {
    db = database();
    if (known) await policy.loadPolicies(db, [{ playerId: ANA, answer: answer('adult', NOW - 1) }]);
    db.hold = true;
    load = policy.loadPolicies(db, [{ playerId: ANA, answer: answer('adult', NOW - 1) }]);
    db.hold = false;
  });

  it('keeps a block', async () => {
    db.saved[ANA] = { blocked: [BEN] };
    policy.setBlocked(ANA, BEN, true);
    db.held[0]();
    await load;
    expect(policy.getPolicy(ANA)).toMatchObject({ ageGroup: 'adult', blocked: new Set([BEN]) });
  });

  it('keeps an answer', async () => {
    policy.setAnswer(ANA, answer('13_to_17'));
    db.held[0]();
    await load;
    expect(policy.getPolicy(ANA).ageGroup).toBe('13_to_17');
  });

  it('keeps the result of a second load', async () => {
    db.saved[ANA] = { removedNames: ['bad'] };
    await policy.loadPolicies(db, [{ playerId: ANA }]);
    db.held[0]();
    await load;
    expect(policy.getPolicy(ANA)).toMatchObject({ ageGroup: 'adult', removedNames: new Set(['bad']) });
  });

  it('keeps a block that a sweep came after', async () => {
    db.saved[ANA] = { blocked: [BEN] };
    policy.setBlocked(ANA, BEN, true);
    policy.dropIdlePolicies(new Set());
    db.held[0]();
    await load;
    expect(policy.getPolicy(ANA).blocked).toEqual(new Set([BEN]));
  });
});

describe('two loads of one player at the same time', () => {
  const LINE = { lineId: 'line-1', textKey: 'one' };
  const MUTE = { id: 'r-1', kind: 'voice', expiresAt: '2026-12-24T09:00:00Z' };
  const SAVED = { restrictions: [MUTE], removedNames: ['bad'], removedLines: [LINE], blocked: [BEN] };
  let db;

  /** Holds a load that has read `saved`. */
  function startLoad(saved, given) {
    db.saved[ANA] = saved;
    db.hold = true;
    const load = policy.loadPolicies(db, [{ playerId: ANA, answer: given }]);
    db.hold = false;
    return async () => {
      db.held.shift()();
      await load;
    };
  }

  beforeEach(async () => {
    db = database({ [ANA]: SAVED });
    await policy.loadPolicies(db, [{ playerId: ANA, answer: answer('adult') }]);
    db.rpc.mockClear();
  });

  it('both end when they read what memory has', async () => {
    const finish = startLoad(SAVED);
    for (let i = 0; i < 3; i++) await policy.loadPolicies(db, [{ playerId: ANA }]);
    await finish();
    expect(db.rpc).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['the end of a restriction', { restrictions: [{ ...MUTE, expiresAt: '2026-12-25T09:00:00Z' }] }],
    ['a restriction', { restrictions: [MUTE, { id: 'r-2', kind: 'suspended', expiresAt: null }] }],
    ['a removed name', { removedNames: ['bad', 'worse'] }],
    ['a removed line', { removedLines: [{ ...LINE, lineId: 'line-2' }] }],
    ['the text of a removed line', { removedLines: [{ ...LINE, textKey: 'two' }] }],
    ['a block', { blocked: [] }],
  ])('the older one does not bring back %s', async (_what, older) => {
    const before = policy.getPolicy(ANA);
    const finish = startLoad({ ...SAVED, ...older });
    db.saved[ANA] = SAVED;
    await policy.loadPolicies(db, [{ playerId: ANA }]);
    await finish();
    expect(policy.getPolicy(ANA)).toEqual(before);
    expect(db.rpc).toHaveBeenCalledTimes(3);
  });

  it('keep a newer answer that only one of them has', async () => {
    const finish = startLoad(SAVED, answer('13_to_17', NOW + 1));
    await policy.loadPolicies(db, [{ playerId: ANA }]);
    await finish();
    expect(policy.getPolicy(ANA).ageGroup).toBe('13_to_17');
  });
});

it('gives a missing block to a first load that is running, without another read', async () => {
  const db = database();
  db.hold = true;
  const load = policy.loadPolicies(db, [{ playerId: ANA }]);
  for (let i = 0; i < 3; i++) expect(policy.addMissingBlocks([ANA, BEN], BEN)).toEqual([]);
  db.held[0]();
  await load;
  expect(policy.getPolicy(ANA).blocked).toEqual(new Set([BEN]));
  expect(db.rpc).toHaveBeenCalledTimes(1);
  // The next load asks the database again.
  expect((await loaded({})).blocked.size).toBe(0);
});

it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])('gives a missing block to a load that has just had its answer, %i steps later', async (steps) => {
  const db = database();
  db.hold = true;
  const load = policy.loadPolicies(db, [{ playerId: ANA }]);
  db.held[0]();
  for (let i = 0; i < steps; i++) await null;
  policy.addMissingBlocks([ANA], BEN);
  await load;
  expect(policy.getPolicy(ANA).blocked).toEqual(new Set([BEN]));
});

it('blocks and unblocks at once, and leaves policies read before as they were', async () => {
  const before = await loaded({}, answer('adult'));
  policy.setBlocked(ANA, BEN, true);
  expect(policy.getPolicy(ANA).blocked).toEqual(new Set([BEN]));
  policy.setBlocked(ANA, BEN, false);
  expect(policy.getPolicy(ANA).blocked.size).toBe(0);
  expect(before.blocked.size).toBe(0);
});

it('adds a missing block only to players in memory, and names those', async () => {
  await loaded({});
  expect(policy.addMissingBlocks([ANA, BEN], BEN)).toEqual([ANA]);
  expect(policy.getPolicy(ANA).blocked).toEqual(new Set([BEN]));
  expect(policy.addMissingBlocks([ANA, BEN], BEN)).toEqual([]);
});

it('drops the policies of players who are gone', async () => {
  await policy.loadPolicies(database(), [ANA, BEN].map((playerId) => ({ playerId, answer: answer('adult') })));
  policy.dropIdlePolicies(new Set([BEN]));
  expect(policy.seatRefusal(policy.getPolicy(ANA))).toBe('rules_required');
  expect(policy.seatRefusal(policy.getPolicy(BEN))).toBeNull();
});

it('treats unknown players as adults who agreed in every other test file, without the database', async () => {
  jest.resetModules();
  const fresh = require('../safety/policy');
  const db = database();
  await fresh.loadPolicies(db, [{ playerId: ANA, answer: null }]);
  expect(db.rpc).not.toHaveBeenCalled();
  expect(fresh.getPolicy(ANA).playerId).toBe(ANA);
  expect(fresh.seatRefusal(fresh.getPolicy(ANA))).toBeNull();
  expect(fresh.isAdult(fresh.getPolicy(ANA))).toBe(true);
  expect(fresh.canUseVoice(fresh.getPolicy(ANA))).toBe(true);
});

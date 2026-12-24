'use strict';

const { broadcastStateUpdate, broadcastToViews, enableCompactUpdates, sendGameInit } = require('../game/gameBroadcast');
const { applyAsk, applyDeclaration, applyForcedFailedDeclaration } = require('../game/gameEngine');
const {
  buildPersistedSnapshot, createGameState, describeLastMove, serializeForPlayer, serializePlayers, serializePublicState,
} = require('../game/gameState');
const { _clearAll, registerConnection } = require('../game/gameStore');
const { buildHalfSuitMap } = require('../game/halfSuits');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');
const { lineIdOf, viewFor } = require('../safety/views');

const [ANA, BEN, CAT, DAN, EVE, FAY] = Array.from({ length: 6 }, (_, i) => `${i + 1}`.repeat(8) + '-1111-4111-8111-111111111111');
const PICKED = generatedName('a name from the lists');
const VARIANT = 'remove_7s';
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const _answer = ageGroup => ({ ageGroup, rulesVersion: RULES_VERSION, answeredAt: new Date().toISOString() });
const ADULT = _answer('adult');
const TEEN = _answer('13_to_17');
const REFUSED_TEXT = 'fuck you';
const CLIPS = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map(start => `${start}-1111-4111-8111-111111111111`);

const _line = (text, clip) => ({ text, avatarId: 'avatar-3', audioUrl: `https://media.example/custom-taunts/${BEN}/${clip}.wav` });
const _player = (playerId, displayName, fields) => ({ playerId, displayName, ...fields });
const ben = _player(BEN, 'Benedict Typed', { customTaunts: { given: [_line('Nice try', CLIPS[0])], denied: [_line('Not today', CLIPS[1])] } });

/** Loads what the database would say about these players. */
async function _know(saved) {
  const db = { rpc: (_name, { p_player_ids: ids }) => ({
    abortSignal: async () => ({ data: Object.fromEntries(ids.map(id => [id, { ...NOTHING_SAVED, ...saved[id] }])), error: null }),
  }) };
  await policy.loadPolicies(db, Object.keys(saved).map(playerId => ({ playerId })));
}

/** Six people, named Player 0 to 5 unless another name is given. */
function _game(names = {}) {
  return createGameState({
    roomCode: 'VIEWS1', roomId: 'views', variant: VARIANT, playerCount: 6,
    seats: [ANA, BEN, CAT, DAN, EVE, FAY].map((playerId, seatIndex) => ({
      seatIndex, playerId, displayName: names[playerId] ?? `Player ${seatIndex}`, avatarId: 'avatar-3',
      teamId: 1 + seatIndex % 2, isBot: false, isGuest: false,
      ...(playerId === BEN && { customTaunts: ben.customTaunts }),
    })),
  });
}

function _join(gs, playerId, { compact = false } = {}) {
  const socket = { readyState: 1, sent: [], send: frame => socket.sent.push(frame) };
  if (compact) enableCompactUpdates(socket);
  registerConnection(gs.roomCode, playerId, socket);
  sendGameInit(gs, playerId, socket);
  socket.sent.length = 0;
  return socket;
}

const _allAdults = () => _know(Object.fromEntries([ANA, BEN, CAT, DAN, EVE, FAY].map(id => [id, ADULT])));

beforeEach(() => policy._setTestDefault(null));

afterEach(() => {
  policy.dropIdlePolicies(new Set());
  _clearAll();
});

describe('names', () => {
  const names = (viewer, ...players) => players.map(player => viewFor(viewer, players).nameOf(player));

  it('are the typed ones for an adult, except where the owner may not show it', async () => {
    await _know({
      [ANA]: ADULT, [BEN]: ADULT, [CAT]: TEEN, [DAN]: { ...ADULT, removedNames: [textKey('Danny Typed')] }, [EVE]: ADULT,
    });
    expect(names(ANA, ben, _player(CAT, 'Catherine Typed'), _player(DAN, 'Danny Typed'), _player(EVE, REFUSED_TEXT), _player(FAY, 'Fay Typed')))
      .toEqual(['Benedict Typed', ...[CAT, DAN, EVE, FAY].map(generatedName)]);
  });

  it('are app-made for a teen and for a viewer nobody loaded, and a picked one stays', async () => {
    await _know({ [ANA]: TEEN, [BEN]: ADULT, [CAT]: TEEN });
    for (const viewer of [ANA, FAY]) {
      expect(names(viewer, ben, _player(CAT, PICKED))).toEqual([generatedName(BEN), PICKED]);
    }
  });

  it('are app-made for someone the viewer blocked, and only for them', async () => {
    await _know({ [ANA]: { ...ADULT, blocked: [BEN, CAT] }, [BEN]: ADULT, [CAT]: ADULT, [DAN]: ADULT });
    expect(names(ANA, ben, _player(CAT, PICKED), _player(DAN, 'Danny Typed'))).toEqual([generatedName(BEN), PICKED, 'Danny Typed']);
    expect(names(DAN, ben)).toEqual(['Benedict Typed']);
  });

  it('never bring back a picked name that was removed', async () => {
    await _know({ [ANA]: ADULT, [CAT]: { ...TEEN, removedNames: [textKey(PICKED)] }, [DAN]: TEEN });
    for (const viewer of [ANA, DAN]) expect(names(viewer, _player(CAT, PICKED))).toEqual([generatedName(CAT)]);
  });

  it('are always the saved one for the player themselves', async () => {
    await _know({ [ANA]: TEEN, [DAN]: { ...ADULT, removedNames: [textKey('Danny Typed')] } });
    for (const player of [_player(ANA, 'Ana Typed'), _player(DAN, 'Danny Typed'), _player(FAY, 'Fay Typed')]) {
      expect(names(player.playerId, player)).toEqual([player.displayName]);
    }
  });

  it('stay with a bot from fillWithBots, and with no other seat', async () => {
    await _know({ [ANA]: TEEN });
    const seats = [
      _player('bot_1766480000000_3', 'Ziggy', { isBot: true }),
      _player(BEN, 'Benedict Typed', { isBot: true }),
      _player(CAT, 'Catherine Typed', { isBot: true, botReplacedAt: 1 }),
      _player('bot_5', 'Danny Typed', { isBot: true }),
    ];
    expect(names(ANA, ...seats)).toEqual(['Ziggy', generatedName(BEN), generatedName(CAT), generatedName('bot_5')]);
  });
});

describe('custom lines', () => {
  const lines = (viewer, player = ben) => viewFor(viewer, [player]).linesOf(player);

  it('go to an adult who has not blocked their owner, and to nobody else', async () => {
    await _know({ [ANA]: ADULT, [BEN]: ADULT, [CAT]: TEEN, [DAN]: { ...ADULT, blocked: [BEN] } });
    expect(lines(ANA)).toEqual(ben.customTaunts);
    expect(lines(BEN)).toEqual(ben.customTaunts);
    for (const viewer of [CAT, DAN, FAY]) expect(lines(viewer)).toBeUndefined();
    expect(lines(ANA, _player(CAT, 'Cat'))).toBeUndefined();
  });

  it.each([
    ['a teen', TEEN],
    ['someone nobody loaded', {}],
    ['someone whose lines are off', { ...ADULT, restrictions: [{ id: 'r1', kind: 'lines', expiresAt: null }] }],
  ])('of %s go to nobody', async (_who, owner) => {
    await _know({ [ANA]: ADULT, [BEN]: owner });
    expect(lines(ANA)).toBeUndefined();
    expect(lines(BEN)).toBeUndefined();
  });

  it('lose the ones that were removed, by clip or by text, and the ones the text check refuses', async () => {
    const [byClip, byText, kept] = CLIPS;
    await _know({ [ANA]: ADULT, [BEN]: { ...ADULT, removedLines: [
      { lineId: byClip, textKey: 'other' }, { lineId: 'dddddddd-1111-4111-8111-111111111111', textKey: textKey('Not today') },
    ] } });
    const good = _line('Good one', kept);
    const given = [_line('Nice try', byClip.toUpperCase()), good, _line(REFUSED_TEXT, kept)];
    expect(lines(ANA, { ...ben, customTaunts: { given, denied: [_line('N O T  today!', byText)] } })).toEqual({ given: [good], denied: [] });
    expect(lines(ANA)).toBeUndefined();
  });

  it('are known by the clip at the end of their address', () => {
    expect(lineIdOf(_line('Nice try', CLIPS[0].toUpperCase()))).toBe(CLIPS[0]);
    expect(lineIdOf({ audioUrl: 'https://media.example/ready.wav' })).toBeUndefined();
    expect(lineIdOf({ audioUrl: null })).toBeUndefined();
  });
});

describe('viewers who share a view', () => {
  const key = (viewer, ...players) => viewFor(viewer, players).key;

  it('are six adults without blocks at their table', async () => {
    await _allAdults();
    policy.setBlocked(ANA, 'someone at another table', true);
    const { players } = _game();
    expect(new Set(players.map(({ playerId }) => viewFor(playerId, players).key))).toEqual(new Set(['full']));
  });

  it('are the players who see app-made names and have one themselves', async () => {
    await _know({ [ANA]: TEEN, [BEN]: { ...TEEN, blocked: [ANA] }, [CAT]: TEEN, [DAN]: ADULT });
    const players = [_player(ANA, PICKED), _player(BEN, generatedName(BEN)), _player(CAT, 'Catherine Typed'), _player(DAN, 'Danny Typed')];
    expect(players.map(({ playerId }) => key(playerId, ...players))).toEqual(['safe', 'safe', `player:${CAT}`, 'full']);
  });

  it('do not include someone who blocked a player here, or whose own name the others cannot see', async () => {
    await _know({ [ANA]: { ...ADULT, blocked: [BEN] }, [BEN]: ADULT, [DAN]: { ...ADULT, removedNames: [textKey('Danny Typed')] } });
    const players = [_player(ANA, 'Ana Typed'), ben, _player(DAN, 'Danny Typed')];
    expect(players.map(({ playerId }) => key(playerId, ...players))).toEqual([`player:${ANA}`, 'full', `player:${DAN}`]);
  });

  it('do not include a guest without a saved age whose own name is typed', async () => {
    policy.setAnswer(ANA, { ageGroup: null, rulesVersion: RULES_VERSION, answeredAt: 1 });
    await _know({ [ANA]: {}, [CAT]: TEEN, [DAN]: ADULT });
    const guest = _player(ANA, 'Ana Typed');
    const players = [guest, _player(CAT, PICKED), _player(DAN, 'Danny Typed')];
    expect(viewFor(DAN, players).nameOf(guest)).toBe('Ana Typed');
    expect(key(ANA, ...players)).toBe(`player:${ANA}`);
    expect(viewFor(CAT, players).nameOf(guest)).toBe(generatedName(ANA));
  });
});

describe('a game', () => {
  it('cannot be written for a client without a view', () => {
    const gs = _game();
    for (const serialize of [serializePlayers, serializePublicState, describeLastMove]) expect(() => serialize(gs)).toThrow(TypeError);
  });

  it('is written for its viewer, who alone learns whom they blocked', async () => {
    await _allAdults();
    policy.setBlocked(ANA, BEN, true);
    const gs = _game({ [BEN]: 'Benedict Typed' });
    applyAsk(gs, ANA, BEN, [...gs.hands.get(BEN)][0]);
    const before = JSON.stringify(buildPersistedSnapshot(gs));

    const forAna = serializeForPlayer(gs, ANA);
    expect(forAna.blockedPlayerIds).toEqual([BEN]);
    expect(forAna.players[1].displayName).toBe(generatedName(BEN));
    expect(forAna.players[1]).not.toHaveProperty('customTaunts');
    expect(forAna.gameState.lastMove).toMatch(`Player 0 asked ${generatedName(BEN)} for `);

    const forDan = serializeForPlayer(gs, DAN);
    expect(forDan.blockedPlayerIds).toEqual([]);
    expect(forDan.players[1]).toMatchObject({ displayName: 'Benedict Typed', customTaunts: ben.customTaunts });
    expect(forDan.gameState.lastMove).toBe(gs.lastMove);
    expect(JSON.stringify(forDan)).not.toMatch(/"(agreed|adult|ageGroup|answer)"/);
    expect(JSON.stringify(buildPersistedSnapshot(gs))).toBe(before);
  });
});

describe('the last move', () => {
  const [suit, cards] = [...buildHalfSuitMap(VARIANT)][0];
  let gs, view;

  beforeEach(async () => {
    await _allAdults();
    policy.setBlocked(ANA, BEN, true);
    gs = _game();
    view = viewFor(ANA, gs.players);
  });

  it.each([
    ['an ask', () => applyAsk(gs, BEN, ANA, [...gs.hands.get(ANA)][0])],
    ['a declaration', () => applyDeclaration(gs, BEN, suit, Object.fromEntries(cards.map(card => [card, BEN])))],
    ['a declaration that ran out of time', () => applyForcedFailedDeclaration(gs, BEN, suit)],
  ])('is told again from the IDs of %s', (_what, move) => {
    move();
    expect(gs.lastMove).toContain('Player 1 ');
    expect(describeLastMove(gs, view)).toBe(gs.lastMove.replace('Player 1 ', `${generatedName(BEN)} `));
    expect(describeLastMove(gs, viewFor(DAN, gs.players))).toBe(gs.lastMove);
  });

  it('keeps the two sentences about an abandoned game, and drops any other text', () => {
    expect(describeLastMove(gs, view)).toBeNull();
    applyAsk(gs, BEN, ANA, [...gs.hands.get(ANA)][0]);
    gs.lastMove = 'Player 1 did something older servers wrote down';
    expect(describeLastMove(gs, view)).toBeNull();
    gs.status = 'abandoned';
    for (const text of ['All human players disconnected, so the game was abandoned.', 'The last player left the game.']) {
      gs.lastMove = text;
      expect(describeLastMove(gs, view)).toBe(text);
    }
  });
});

describe('frames', () => {
  it('are built and written once for six adults', async () => {
    await _allAdults();
    const gs = _game();
    const sockets = gs.players.map(({ playerId }) => _join(gs, playerId, { compact: true }));
    const buildFrame = jest.fn(view => ({ type: 'test', name: view.nameOf(gs.players[1]) }));
    const written = jest.spyOn(JSON, 'stringify');

    broadcastToViews(gs, buildFrame, ANA);
    gs.currentTurnPlayerId = BEN;
    broadcastStateUpdate(gs);
    const count = written.mock.calls.length;
    written.mockRestore();

    expect(buildFrame).toHaveBeenCalledTimes(1);
    expect(count).toBe(2);
    expect(sockets.map(({ sent }) => sent.length)).toEqual([1, 2, 2, 2, 2, 2]);
  });

  it('for a viewer who blocks someone build on what that viewer had, also when others had the same', async () => {
    await _allAdults();
    const gs = _game();
    const [ana, , , dan] = gs.players.map(({ playerId }) => _join(gs, playerId, { compact: true }));

    policy.setBlocked(ANA, BEN, true);
    gs.currentTurnPlayerId = BEN;
    broadcastStateUpdate(gs);
    const turn = [{ playerId: ANA, isCurrentTurn: false }, { playerId: BEN, isCurrentTurn: true }];
    expect(ana.sent.map(JSON.parse)).toEqual([{ type: 'game_delta', state: { currentTurnPlayerId: BEN },
      players: [turn[0], { ...turn[1], displayName: generatedName(BEN), customTaunts: null }] }]);
    expect(dan.sent.map(JSON.parse)).toEqual([{ type: 'game_delta', state: { currentTurnPlayerId: BEN }, players: turn }]);

    policy.setBlocked(ANA, BEN, false);
    broadcastStateUpdate(gs);
    expect(JSON.parse(ana.sent[1])).toEqual({ type: 'game_delta',
      players: [{ playerId: BEN, displayName: 'Player 1', customTaunts: ben.customTaunts }] });
    expect(dan.sent).toHaveLength(1);
  });
});

'use strict';

const { getSupabaseClient } = require('../db/supabase');
const { decideBotMove, updateKnowledgeAfterAsk } = require('../game/botLogic');
const { buildDeck } = require('../game/deck');
const { applyAsk } = require('../game/gameEngine');
const { createGameState } = require('../game/gameState');
const { setGame, getGame, registerConnection, _clearAll } = require('../game/gameStore');
const { handleAskCard, scheduleBotTurnIfNeeded, sendGameInit, _cancelAskHandoff, cancelTurnTimer, cancelBotTimer } = require('../game/gameSocketServer');

jest.mock('../db/supabase', () => ({ getSupabaseClient: jest.fn() }));
jest.mock('../game/botLogic', () => ({ ...jest.requireActual('../game/botLogic'), decideBotMove: jest.fn() }));

const roomCode = 'BOTASK';
const [bot, opponent, observer] = ['seat0', 'seat1', 'seat2'];
const seats = Array.from({ length: 6 }, (_, i) => ({
  seatIndex: i, teamId: i % 2 + 1, playerId: 'seat' + i, displayName: 'Seat ' + i, isBot: i === 0,
}));

describe('server-controlled multi-card asks', () => {
  let gs, frames, ws, rpc;

  beforeEach(() => {
    jest.useFakeTimers();
    rpc = jest.fn().mockResolvedValue({ error: null });
    getSupabaseClient.mockReturnValue({ rpc });
    decideBotMove.mockReset();
    gs = createGameState({ roomCode, roomId: 'local', variant: 'remove_7s', playerCount: 6, seats });
    const hands = [['10_d'], ['11_d', '12_d', '2_h'], ['2_c'], ['13_d'], ['8_d'], ['9_d']];
    seats.forEach(({ playerId }, i) => gs.hands.set(playerId, new Set(hands[i])));
    setGame(roomCode, gs);
    frames = [];
    ws = { readyState: 1, send: raw => frames.push(JSON.parse(raw)), close: jest.fn() };
    registerConnection(roomCode, observer, ws);
  });

  afterEach(() => {
    _cancelAskHandoff(gs);
    cancelTurnTimer(roomCode);
    cancelBotTimer(roomCode);
    _clearAll();
    jest.useRealTimers();
  });

  function _asks() {
    return frames.filter(frame => frame.type === 'ask_result');
  }

  async function _start(known = ['11_d', '12_d']) {
    decideBotMove.mockReturnValueOnce({
      action: 'ask', targetId: opponent, cardId: '11_d', knownAskCardIds: known,
      botAskNarration: { reason: 'known_holder', focusCardId: '13_d' },
    });
    scheduleBotTurnIfNeeded(gs);
    await jest.advanceTimersByTimeAsync(gs.botDelayMs);
  }

  async function _finishPlayback() {
    await jest.advanceTimersByTimeAsync(gs.askHandoff.playbackEndsAt - Date.now());
  }

  async function _startDiamondTakeback(difficulty) {
    gs.botDifficulty = difficulty;
    decideBotMove.mockImplementation(jest.requireActual('../game/botLogic').decideBotMove);
    gs.hands.set(bot, new Set(['10_d', '11_d', '12_d']));
    gs.hands.set(opponent, new Set(['8_d', '2_h']));
    gs.hands.set('seat4', new Set(['3_c']));
    const placed = new Set([...gs.hands.values()].flatMap(hand => [...hand]));
    buildDeck(gs.variant).filter(id => !placed.has(id)).forEach((card, i) => {
      gs.hands.get(seats[1 + i % 5].playerId).add(card);
    });
    gs.currentTurnPlayerId = opponent;
    for (const cardId of ['11_d', '12_d', '13_d']) {
      const { success } = applyAsk(gs, opponent, bot, cardId);
      updateKnowledgeAfterAsk(gs, opponent, bot, cardId, success);
    }
    expect(gs.currentTurnPlayerId).toBe(bot);
    scheduleBotTurnIfNeeded(gs);
    await jest.advanceTimersByTimeAsync(gs.botDelayMs);
    await _finishPlayback();
  }

  it('Easy takes back the two known diamonds in separately scheduled asks', async () => {
    await _startDiamondTakeback('easy');
    expect(_asks()).toHaveLength(1);
    expect(gs.askHandoff).toBeUndefined();
    await jest.advanceTimersToNextTimerAsync();
    const asks = _asks();
    expect(asks.map(result => result.cardId).sort()).toEqual(['11_d', '12_d']);
    expect(asks.every(result => result.targetId === opponent && result.success)).toBe(true);
    for (const result of asks) {
      expect(result.batchCardIds).toBeUndefined();
      expect(result.animation.checkMs).toBeGreaterThan(0);
    }
  });

  it.each(['medium', 'hard'])('%s shows both publicly collected diamonds from the start of the takeback', async difficulty => {
    await _startDiamondTakeback(difficulty);
    const asks = _asks();
    const order = asks.map(result => result.cardId);
    expect([...order].sort()).toEqual(['11_d', '12_d']);
    expect(asks.every(result => result.targetId === opponent && result.success)).toBe(true);
    expect(asks.map(result => result.batchCardIds)).toEqual([order, order]);
    expect(asks[0].animation.checkMs).toBeGreaterThan(0);
    expect(asks[1].animation.checkMs).toBe(0);
  });

  it.each([false, true])('keeps the final guess private until it is asked (success %s)', async success => {
    if (success) {
      gs.hands.get('seat3').delete('13_d');
      gs.hands.get(opponent).add('13_d');
    }
    await _start();
    decideBotMove.mockReturnValueOnce({ action: 'ask', targetId: opponent, cardId: '13_d' });
    sendGameInit(gs, observer, ws);
    expect(JSON.stringify(frames)).not.toMatch(/12_d|13_d|knownAskCardIds/);
    expect(_asks()[0].batchCardIds).toBeUndefined();
    await _finishPlayback();
    expect(_asks()[1].batchCardIds).toEqual(['11_d', '12_d']);
    expect(JSON.stringify(frames)).not.toContain('13_d');
    await _finishPlayback();
    expect(_asks()[2]).toMatchObject({ askerId: bot, targetId: opponent, cardId: '13_d',
      batchCardIds: ['11_d', '12_d', '13_d'], success });
    expect(_asks().slice(1).map(frame => frame.animation.checkMs)).toEqual([0, 0]);
    expect(_asks()[2].animation.replyMs).toBeGreaterThanOrEqual(1000);
    await _finishPlayback();
    expect(_asks()).toHaveLength(3);
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(decideBotMove).toHaveBeenCalledTimes(2);
    expect(gs.currentTurnPlayerId).toBe(success ? bot : opponent);
    expect([...gs.hands.get(bot)]).toEqual(success ? ['10_d', '11_d', '12_d', '13_d'] : ['10_d', '11_d', '12_d']);
  });

  it('extends the fan past a private deduction only once that rank has been asked', async () => {
    gs.hands.get('seat3').delete('13_d');
    gs.hands.get(opponent).add('13_d');
    gs.botKnowledge.set(opponent, new Map([['11_d', true], ['13_d', true]]));
    const order = ['11_d', '12_d', '13_d'];
    await _start(order);
    expect(_asks()[0].batchCardIds).toBeUndefined();
    expect(JSON.stringify(_asks()[0])).not.toMatch(/12_d|13_d/);

    await _finishPlayback();
    expect(_asks()[1]).toMatchObject({ cardId: '12_d', batchCardIds: order, success: true });
    expect(_asks()[1].animation.replyMs).toBeGreaterThanOrEqual(1000);
    await _finishPlayback();
    expect(_asks()[2]).toMatchObject({ cardId: '13_d', batchCardIds: order, success: true });
    expect(_asks()[2].animation.replyMs).toBeLessThan(_asks()[1].animation.replyMs);
  });

  it('holds the announced ranks when a human reclaims the bot seat during playback', async () => {
    const order = ['11_d', '12_d'];
    gs.botKnowledge.set(opponent, new Map(order.map(card => [card, true])));
    await _start(order);
    expect(_asks()[0].batchCardIds).toEqual(order);
    gs.players[0].isBot = false;
    await handleAskCard(roomCode, bot, opponent, order[1], order, ws);
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'ASK_RESOLVING' });
    await _finishPlayback();
    expect(_asks()).toHaveLength(1);
    expect(gs.hands.get(opponent).has(order[1])).toBe(true);
    expect(gs.askHandoff).toBeUndefined();
  });

  it.each([true, false])('keeps an uncertain opening ask to one card (success %s)', async success => {
    const cardId = success ? '11_d' : '13_d';
    decideBotMove.mockReturnValueOnce({ action: 'ask', targetId: opponent, cardId });
    scheduleBotTurnIfNeeded(gs);
    await jest.advanceTimersByTimeAsync(gs.botDelayMs);
    await _finishPlayback();
    expect(_asks()).toHaveLength(1);
    expect(_asks()[0]).toMatchObject({ cardId, success });
    expect(_asks()[0].batchCardIds).toBeUndefined();
    expect(gs.askHandoff).toBeUndefined();
    expect(decideBotMove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another opponent', { action: 'ask', targetId: 'seat3', cardId: '13_d' }],
    ['another half-suit', { action: 'ask', targetId: opponent, cardId: '2_h' }],
    ['a declaration', { action: 'declare', halfSuitId: 'high_d', assignment: {} }],
  ])('ends the batch before %s and resumes ordinary bot play', async (_, next) => {
    gs.hands.get(bot).add('3_h');
    await _start(['11_d']);
    decideBotMove.mockReturnValueOnce(next);
    await _finishPlayback();
    expect(_asks()).toHaveLength(1);
    expect(_asks()[0].batchCardIds).toBeUndefined();
    expect(gs.askHandoff).toBeUndefined();
    expect(gs.currentTurnPlayerId).toBe(bot);

    decideBotMove.mockReturnValueOnce({ action: 'ask', targetId: 'seat3', cardId: '13_d' });
    await jest.advanceTimersToNextTimerAsync();
    expect(_asks()[1]).toMatchObject({ cardId: '13_d', targetId: 'seat3' });
    expect(_asks()[1].batchCardIds).toBeUndefined();
  });

  it.each(['miss', 'empty target', 'reclaimed seat'])('cancels unplayed cards on %s', async reason => {
    if (reason === 'miss') {
      gs.hands.get(opponent).delete('11_d');
      gs.botKnowledge.set(opponent, new Map([['12_d', true]]));
    }
    if (reason === 'empty target') gs.hands.set(opponent, new Set(['11_d']));
    await _start();
    if (reason === 'reclaimed seat') gs.players[0].isBot = false;
    await _finishPlayback();
    expect(_asks()).toHaveLength(1);
    expect(JSON.stringify(frames)).not.toMatch(/12_d|13_d/);
    expect(gs.askHandoff).toBeUndefined();
    expect(decideBotMove).toHaveBeenCalledTimes(1);
  });

  it('publishes only the committed prefix when saving the second card fails', async () => {
    await _start();
    rpc.mockRejectedValueOnce(new Error('save unavailable'));
    await _finishPlayback();
    expect(_asks()).toHaveLength(1);
    expect(JSON.stringify(frames)).not.toMatch(/12_d|13_d/);
    expect(frames).toContainEqual(expect.objectContaining({ type: 'error', code: 'SAVE_FAILED' }));
    expect(getGame(roomCode)).toBeUndefined();
  });
});

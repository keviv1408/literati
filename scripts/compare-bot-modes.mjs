import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import bot from '../backend/src/game/botLogic.js';
import { chooseBotAskContinuation } from '../backend/src/game/botAskBatch.js';
import engine from '../backend/src/game/gameEngine.js';
import { createGameState, getPlayerTeam } from '../backend/src/game/gameState.js';
import { buildCardToHalfSuitMap } from '../backend/src/game/halfSuits.js';

const modes = ['easy', 'medium', 'hard'];
const variants = ['remove_7s', 'remove_8s', 'remove_2s'];
const currentPolicy = { bot, chooseBotAskContinuation };

// Match the soak runner's Mulberry32 deals on Node versions without TypeScript support.
function _random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let sample = Math.imul(state ^ (state >>> 15), state | 1);
    sample ^= sample + Math.imul(sample ^ (sample >>> 7), sample | 61);
    return ((sample ^ (sample >>> 14)) >>> 0) / 4294967296;
  };
}

function _stats() {
  return { asks: 0, hits: 0, multiAsks: 0, finalGuesses: 0, threatMisses: 0, declarations: 0, correct: 0, voluntaryPasses: 0 };
}

function _threatSuits(gs, targetId, cardSuits) {
  const counts = new Map();
  for (const [card, held] of gs.botKnowledge.get(targetId) ?? []) {
    if (held) {
      const suit = cardSuits.get(card);
      counts.set(suit, (counts.get(suit) ?? 0) + 1);
    }
  }
  for (const [suit, lowerBound] of gs.botHalfSuitPresence?.get(targetId) ?? []) {
    counts.set(suit, Math.max(lowerBound, counts.get(suit) ?? 0));
  }
  return [...counts].filter(([, n]) => n >= 3).map(([suit]) => suit);
}

function _pairRuns(history) {
  let pair = '';
  let length = 0;
  let askers = new Set();
  let runs = 0;
  let longest = 0;
  for (const move of history) {
    const next = move.type === 'ask' ? [move.askerId, move.targetId].sort().join('-') : '';
    if (!next || next !== pair) {
      pair = next;
      length = 0;
      askers = new Set();
    }
    if (!next) continue;
    const previouslyCounted = length >= 4 && askers.size === 2;
    length++;
    askers.add(move.askerId);
    if (askers.size === 2) {
      longest = Math.max(longest, length);
      if (length >= 4 && !previouslyCounted) runs++;
    }
  }
  return { runs, longest };
}

function _playAsk(gs, playerId, move, stats, cardSuits, trace, policy) {
  const { targetId, knownAskCardIds } = move;
  const attempted = [];
  let next = { cardId: move.cardId, isGuess: !knownAskCardIds?.length };
  while (next) {
    const { cardId, isGuess } = next;
    const legal = engine.validateAsk(gs, playerId, targetId, cardId);
    assert(legal.valid, legal.error);
    assert.equal(cardSuits.get(cardId), cardSuits.get(move.cardId));
    const threats = _threatSuits(gs, targetId, cardSuits);
    const { success } = engine.applyAsk(gs, playerId, targetId, cardId);
    bot.updateKnowledgeAfterAsk(gs, playerId, targetId, cardId, success);
    bot.updateTeamIntentAfterAsk(gs, playerId, cardId, success);
    attempted.push(cardId);
    stats.asks++;
    stats.hits += Number(success);
    if (attempted.length === 2) stats.multiAsks++;
    if (attempted.length > 1 && isGuess) stats.finalGuesses++;
    if (!success && threats.length && !threats.includes(cardSuits.get(cardId))) stats.threatMisses++;
    if (trace) console.log(gs.lastMove);
    if (isGuess) break;
    assert(success, `Expected known card ${cardId} at seat ${targetId}`);
    next = policy.chooseBotAskContinuation(gs, playerId, targetId, attempted, knownAskCardIds);
  }
}

export function playGame(seed, team1Mode, team2Mode, trace = false, teamPolicies = [null, currentPolicy, currentPolicy]) {
  assert(modes.includes(team1Mode) && modes.includes(team2Mode));
  const size = seed % 2 ? 6 : 8;
  const seats = Array.from({ length: size }, (_, seatIndex) => ({
    seatIndex, teamId: seatIndex % 2 + 1, playerId: `p${seatIndex}`,
    displayName: `Seat ${seatIndex + 1}`, isBot: true, isGuest: false,
  }));
  const variant = variants[(seed - 1) % variants.length];
  const cardSuits = buildCardToHalfSuitMap(variant);
  const teamModes = [null, team1Mode, team2Mode];
  const teams = [null, _stats(), _stats()];
  const random = Math.random;
  Math.random = _random(seed);
  try {
    const gs = createGameState({ seats, roomId: 'local', roomCode: 'local', playerCount: size, variant });
    const teamOf = id => getPlayerTeam(gs, id);
    const teammates = id => engine.getEligibleNextTurnPlayers(gs).filter(pid => teamOf(pid) === teamOf(id));
    while (gs.status === 'active' && gs.moveHistory.length < 600) {
      const playerId = gs.currentTurnPlayerId;
      const team = teamOf(playerId);
      const policy = teamPolicies[team];
      gs.botDifficulty = teamModes[team];
      const stats = teams[team];
      const move = policy.bot.decideBotMove(gs, playerId);
      if (move.action === 'ask') {
        _playAsk(gs, playerId, move, stats, cardSuits, trace, policy);
      } else {
        assert.equal(move.action, 'declare');
        const { assignment, halfSuitId } = move;
        const legal = engine.validateDeclaration(gs, playerId, halfSuitId, assignment);
        assert(legal.valid, legal.error);
        const { correct, newlyEliminated } = engine.applyDeclaration(gs, playerId, halfSuitId, assignment);
        bot.updateKnowledgeAfterDeclaration(gs, halfSuitId, assignment, correct);
        bot.updateTeamIntentAfterDeclaration(gs, halfSuitId);
        stats.declarations++;
        stats.correct += Number(correct);
        for (const id of newlyEliminated) {
          const eligible = teammates(id);
          if (!eligible.length) continue;
          const eliminatedTeam = teamOf(id);
          const eliminatedMode = teamModes[eliminatedTeam];
          const recipient = eliminatedMode === 'hard'
            ? teamPolicies[eliminatedTeam].bot.chooseBotTurnRecipient(gs, id, eligible, eliminatedMode) : eligible[0];
          assert(eligible.includes(recipient));
          gs.turnRecipients.set(id, recipient);
        }
        if (correct && gs.status === 'active' && teamModes[team] === 'hard') {
          const eligible = teammates(playerId);
          if (eligible.length) {
            const next = policy.bot.chooseBotTurnRecipient(gs, playerId, eligible, 'hard');
            assert(eligible.includes(next));
            if (next !== playerId && eligible.includes(playerId)) stats.voluntaryPasses++;
            if (trace) console.log(`Claim by ${playerId}; next seat ${next} (eligible ${eligible.join(', ')})`);
            gs.currentTurnPlayerId = next;
          }
        }
        if (trace) console.log(gs.lastMove);
      }
    }
    assert.equal(gs.status, 'completed',
      `Deal ${seed}, ${team1Mode} vs ${team2Mode}: still active after ${gs.moveHistory.length} moves. Last move: ${gs.lastMove}`);
    assert.equal(gs.scores.team1 + gs.scores.team2, 8);
    assert.equal(gs.declaredSuits.size, 8);
    assert(gs.winner === 1 || gs.winner === 2);
    return { seed, size, variant, team1Mode, team2Mode, winner: gs.winner, scores: gs.scores,
      moves: gs.moveHistory.length, pairs: _pairRuns(gs.moveHistory), team1: teams[1], team2: teams[2] };
  } finally {
    Math.random = random;
  }
}

function _run(args) {
  if (args[0] === '--against') {
    const [, checkout, count, start = '1'] = args;
    const deals = Number(count);
    const firstSeed = Number(start);
    const end = firstSeed + deals;
    assert(checkout && Number.isSafeInteger(deals) && deals > 0 &&
      Number.isSafeInteger(firstSeed) && firstSeed > 0 && Number.isSafeInteger(end),
      'Usage: --against <baseline checkout> <deal count> [first seed]');
    const fromBaseline = createRequire(resolve(checkout, 'backend/package.json'));
    const baseline = { bot: fromBaseline('./src/game/botLogic.js'), ...fromBaseline('./src/game/botAskBatch.js') };
    for (let seed = firstSeed; seed < end; seed++) {
      for (const candidateTeam of [1, 2]) {
        const policies = candidateTeam === 1 ? [null, currentPolicy, baseline] : [null, baseline, currentPolicy];
        const result = playGame(seed, 'hard', 'hard', false, policies);
        console.log(JSON.stringify({ ...result, candidateTeam }));
      }
    }
    return;
  }
  const [deals = '12', first, second] = args;
  assert(Number.isSafeInteger(+deals) && +deals > 0, 'Give a positive integer deal count');
  const firstModes = first ? [first] : modes;
  const secondModes = second ? [second] : modes;
  for (let seed = 1; seed <= +deals; seed++) {
    for (const a of firstModes) {
      for (const b of secondModes) console.log(JSON.stringify(playGame(seed, a, b)));
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) _run(process.argv.slice(2));

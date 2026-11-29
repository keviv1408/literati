import {
  applyStep,
  askSucceeds,
  computeState,
  declareIsCorrect,
  teamOf,
  TUTORIAL_VARIANT,
} from '@/lib/tutorial/engine';
import type { Step, TableState } from '@/lib/tutorial/engine';
import { LESSON_PLAYERS, LESSONS, PLAYERS } from '@/lib/tutorial/script';
import { PRACTICE_ASKS, PRACTICE_DEAL } from '@/lib/tutorial/quickTurn';
import { getCardHalfSuit } from '@/types/game';

function allCards(state: TableState): string[] {
  return Object.values(state.hands).flat();
}

function expectConsistentDeal(state: TableState) {
  const cards = allCards(state);
  const declared = new Set(state.declared.map((d) => d.halfSuitId));
  expect(new Set(cards).size).toBe(cards.length);
  expect(cards.length).toBe(48 - 6 * declared.size);
  for (const card of cards) {
    const halfSuit = getCardHalfSuit(card, TUTORIAL_VARIANT);
    expect(halfSuit).not.toBeNull();
    expect(declared.has(halfSuit!)).toBe(false);
  }
}

describe('tutorial hands', () => {
  it.each(Object.entries(LESSONS))('%s starts midgame and plays legal asks', (_, lesson) => {
    let state = lesson.deal;
    expectConsistentDeal(state);
    expect(state.declared.length).toBeGreaterThan(0);
    for (const ask of lesson.asks) {
      expect(state.turn).toBe(ask.asker);
      expect(teamOf(LESSON_PLAYERS, ask.asker)).not.toBe(teamOf(LESSON_PLAYERS, ask.target));
      expect(state.hands[ask.target].length).toBeGreaterThan(0);
      expect(state.hands[ask.asker]).not.toContain(ask.card);
      const suit = getCardHalfSuit(ask.card, TUTORIAL_VARIANT);
      expect(state.hands[ask.asker].some(card => getCardHalfSuit(card, TUTORIAL_VARIANT) === suit)).toBe(true);
      state = applyStep(state, ask, LESSON_PLAYERS);
      expectConsistentDeal(state);
    }
  });

  it('uses the observed queen to complete the declaration', () => {
    const { deal, asks } = LESSONS.declaration;
    expect(asks[0]).toMatchObject({ asker: 'maya', target: 'raj', card: '12_c' });
    expect(deal.hands.raj).toContain('12_c');
    expect(deal.hands.maya).toContain('11_c');
    const state = computeState(deal, asks, asks.length - 1, LESSON_PLAYERS);
    expect(state.turn).toBe('you');
    const declaration: Step = {
      kind: 'declare', declarer: 'you', halfSuit: 'high_c', text: '',
      assignment: { '8_c': 'you', '9_c': 'you', '10_c': 'you', '11_c': 'maya', '12_c': 'maya', '13_c': 'you' },
    };
    expect(declareIsCorrect(state, declaration)).toBe(true);
    expect(declareIsCorrect(state, { ...declaration, assignment: { ...declaration.assignment, '12_c': 'ana' } })).toBe(false);
    const scored = applyStep(state, declaration, LESSON_PLAYERS);
    expect(scored.scores.team1).toBe(deal.scores.team1 + 1);
    expectConsistentDeal(scored);
  });

  it('lets the learner signal with a miss and block by recovering the observed card', () => {
    const signal = LESSONS.signaling;
    expect(signal.asks[0].card).toBe(LESSONS.declaration.asks[0].card);
    expect(signal.asks[0].asker).toBe('you');
    expect(signal.deal.hands.maya).toContain(signal.asks[0].card);
    expect(askSucceeds(signal.deal, signal.asks[0])).toBe(false);

    const block = LESSONS.blocking;
    const final = computeState(block.deal, block.asks, block.asks.length - 1, LESSON_PLAYERS);
    expect(block.deal.hands.maya).toContain('12_c');
    expect(final.hands.you).toContain('12_c');
    expect(final.turn).toBe('you');
  });
});

describe('lobby practice hand', () => {
  it('returns the turn to the learner through legal asks and leaves Low Diamonds declarable', () => {
    let state = PRACTICE_DEAL;
    const outcomes = [];
    for (const ask of PRACTICE_ASKS) {
      expectConsistentDeal(state);
      expect(state.turn).toBe(ask.asker);
      expect(teamOf(PLAYERS, ask.asker)).not.toBe(teamOf(PLAYERS, ask.target));
      const suit = getCardHalfSuit(ask.card, TUTORIAL_VARIANT);
      expect(state.hands[ask.asker].some(card => getCardHalfSuit(card, TUTORIAL_VARIANT) === suit)).toBe(true);
      expect(state.hands[ask.asker]).not.toContain(ask.card);
      outcomes.push(askSucceeds(state, ask));
      state = applyStep(state, ask, PLAYERS);
    }
    expect(outcomes).toEqual([true, false, true, false]);
    expect(state.turn).toBe('you');
    const declaration: Step = {
      kind: 'declare', declarer: 'you', halfSuit: 'low_d', text: '',
      assignment: { '1_d': 'you', '2_d': 'ana', '3_d': 'you', '4_d': 'raj', '5_d': 'you', '6_d': 'you' },
    };
    expect(declareIsCorrect(state, declaration)).toBe(true);
    const scored = applyStep(state, declaration, PLAYERS);
    expectConsistentDeal(scored);
    expect(scored.scores.team1).toBe(PRACTICE_DEAL.scores.team1 + 1);
  });
});

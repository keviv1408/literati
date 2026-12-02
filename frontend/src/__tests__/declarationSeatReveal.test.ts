/**
 * @jest-environment jsdom
 */

import {
  compareDeclaration,
  DECLARATION_REVEAL_MS,
} from '@/lib/declarationSeatReveal';
import type { DeclarationFailedPayload, DeclarationResultPayload } from '@/types/game';

function buildPayload(): DeclarationFailedPayload {
  return {
    type: 'declarationFailed',
    declarerId: 'p1',
    halfSuitId: 'low_s',
    winningTeam: 2,
    assignment: {
      '1_s': 'p1',
      '2_s': 'p1',
      '3_s': 'p1',
      '4_s': 'p2',
      '5_s': 'p2',
      '6_s': 'p2',
    },
    wrongAssignmentDiffs: [
      {
        card: '2_s',
        claimedPlayerId: 'p1',
        actualPlayerId: 'p2',
      },
    ],
    actualHolders: {
      '1_s': 'p1',
      '2_s': 'p2',
      '3_s': 'p1',
      '4_s': 'p2',
      '5_s': 'p2',
      '6_s': 'p2',
    },
    lastMove: 'Alice declared Low Spades — incorrect! Team 2 scores',
  };
}

function buildSuccessPayload(): DeclarationResultPayload {
  return {
    type: 'declaration_result',
    declarerId: 'p1',
    halfSuitId: 'low_s',
    correct: true,
    winningTeam: 1,
    newTurnPlayerId: 'p1',
    assignment: {
      '1_s': 'p1',
      '2_s': 'p2',
      '3_s': 'p1',
      '4_s': 'p2',
      '5_s': 'p2',
      '6_s': 'p2',
    },
    lastMove: 'Alice declared Low Spades — correct! Team 1 scores',
  };
}

describe('compareDeclaration', () => {
  it('shows the claimed and actual holders for each miss and groups correct cards by holder', () => {
    const result = compareDeclaration(buildPayload(), 'remove_7s');
    expect(result).toMatchObject({
      total: 6, correct: 5, missed: [{ card: '2_s', claimed: 'p1', holder: 'p2' }],
    });
    expect([...result.correctByHolder]).toEqual([['p1', ['1_s', '3_s']], ['p2', ['4_s', '5_s', '6_s']]]);
  });

  it('uses the confirmed assignment as the holders on a successful declaration', () => {
    const result = compareDeclaration(buildSuccessPayload(), 'remove_7s');
    expect(result).toMatchObject({ total: 6, correct: 6, missed: [] });
    expect([...result.correctByHolder]).toEqual([['p1', ['1_s', '3_s']], ['p2', ['2_s', '4_s', '5_s', '6_s']]]);
  });
});

describe('DECLARATION_REVEAL_MS', () => {
  it('shows declared cards for seven seconds', () => {
    expect(DECLARATION_REVEAL_MS).toBe(7000);
  });
});

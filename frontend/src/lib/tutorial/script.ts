import { computeState, type Step, type TableState, type TutorialPlayer } from './engine';

export const PLAYERS: TutorialPlayer[] = [
  { id: 'you', name: 'You', teamId: 1, avatarId: 'avatar-3' },
  { id: 'maya', name: 'Maya', teamId: 2, avatarId: 'avatar-12' },
  { id: 'raj', name: 'Raj', teamId: 1 },
  { id: 'lin', name: 'Lin', teamId: 2, avatarId: 'avatar-4' },
  { id: 'ana', name: 'Ana', teamId: 1 },
  { id: 'omar', name: 'Omar', teamId: 2 },
];

const [you, maya, raj, ...otherSeats] = PLAYERS;

// Maya sits on the learner's team for the declaration hand.
export const LESSON_PLAYERS: TutorialPlayer[] = [
  you, { ...raj, teamId: 2 }, { ...maya, teamId: 1 }, ...otherSeats,
];

type Ask = Extract<Step, { kind: 'ask' }>;

export interface Lesson {
  title: string;
  opening: string;
  deal: TableState;
  asks: Ask[];
  instruction: string;
  takeaway: string;
}

const deal: TableState = {
  hands: {
    you: ['8_c', '9_c', '10_c'],
    raj: ['12_c', '8_s', '3_d'],
    maya: ['11_c', '6_d', '11_s'],
    lin: ['1_d', '2_d', '12_s'],
    ana: ['4_d', '10_s', '13_s'],
    omar: ['13_c', '5_d', '9_s'],
  },
  turn: 'maya',
  scores: { team1: 3, team2: 2 },
  declared: [
    { halfSuitId: 'low_s', teamId: 1, declaredBy: 'ana' },
    { halfSuitId: 'low_c', teamId: 2, declaredBy: 'raj' },
    { halfSuitId: 'low_h', teamId: 1, declaredBy: 'maya' },
    { halfSuitId: 'high_h', teamId: 2, declaredBy: 'omar' },
    { halfSuitId: 'high_d', teamId: 1, declaredBy: 'you' },
  ],
};

const leadIn: Ask[] = [
  { kind: 'ask', asker: 'maya', target: 'raj', card: '12_c', text: 'Raj gives Maya the Q♣. Maya asks again.' },
  { kind: 'ask', asker: 'maya', target: 'raj', card: '13_c', text: 'Raj has no K♣. He gets the turn.' },
  { kind: 'ask', asker: 'raj', target: 'you', card: '13_s', text: 'You have no K♠. Your turn.' },
];

export const LESSONS = {
  declaration: {
    title: 'Follow the queen',
    opening: 'Maya holds J♣, so she can ask Raj for another High Club. Watch the queen.',
    deal,
    asks: [
      ...leadIn,
      { kind: 'ask', asker: 'you', target: 'omar', card: '13_c', text: 'Omar gives you K♣. You keep the turn.' },
    ],
    instruction: 'Try Omar for the K♣. Pick High Clubs in your hand.',
    takeaway: 'You saw Raj give Maya the queen. Naming her as its holder scored a point for your team.',
  },
  signaling: {
    title: 'Signal to Maya',
    opening: 'Maya has the Q♣. Let her know you hold High Clubs too.',
    deal: computeState(deal, leadIn, leadIn.length - 1, LESSON_PLAYERS),
    asks: [
      { kind: 'ask', asker: 'you', target: 'raj', card: '12_c', text: 'Raj has no Q♣. Raj asks next.' },
    ],
    instruction: 'It’s your turn now. Pick High Clubs and ask Raj for the Q♣ he gave Maya.',
    takeaway: 'Maya holds the queen, so she knew Raj would say no. Your ask told her you hold another High Club. The signal cost you the turn.',
  },
  blocking: {
    title: 'Block Raj',
    opening: 'Raj is collecting High Clubs. Watch for a card you can take back.',
    deal: {
      ...deal, turn: 'raj',
      hands: { ...deal.hands, raj: ['11_c', '8_s', '3_d'], maya: ['12_c', '6_d', '11_s'] },
    },
    asks: [
      { kind: 'ask', asker: 'raj', target: 'maya', card: '12_c', text: 'Maya gives Raj the Q♣. Raj asks again.' },
      { kind: 'ask', asker: 'raj', target: 'you', card: '13_c', text: 'You have no K♣. Your turn.' },
      { kind: 'ask', asker: 'you', target: 'raj', card: '12_c', text: 'You take Q♣ back from Raj and keep the turn.' },
    ],
    instruction: 'Take back the High Club you saw move. Pick High Clubs.',
    takeaway: 'You took the queen before Raj could collect the set. His team now needs that card back to score.',
  },
} satisfies Record<string, Lesson>;

export type LessonId = keyof typeof LESSONS;

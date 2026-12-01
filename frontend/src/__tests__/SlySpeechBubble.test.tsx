import { render, within } from '@testing-library/react';
import AskSpeechBubbleOverlay from '@/components/AskSpeechBubbleOverlay';
import captions from '@/locales/en-sly.json';
import type { GamePlayer } from '@/types/game';

// A tab opened before Sly shipped only has the original caption exports.
jest.mock('@/lib/tableSpeech', () => ({ askQuestionKey: jest.fn(), englishAskParts: jest.fn() }));

it('renders a Sly ask when the tab retained the old speech module', () => {
  const table = document.createElement('div');
  table.className = 'game-table-space';
  const seat = table.appendChild(document.createElement('div'));
  const sly: GamePlayer = {
    playerId: 'asker', displayName: 'Sly', avatarId: 'avatar-13', teamId: 1,
    seatIndex: 0, cardCount: 4, isBot: false, isGuest: false, isCurrentTurn: true,
  };
  render(<AskSpeechBubbleOverlay players={[sly]}
    bubble={{ variant: 'ask', askerId: sly.playerId, cards: ['1_s'], seat, text: '' }} />);
  expect(within(table).getByTestId('ask-speech-bubble-text')).toHaveTextContent(captions['sly/ask/1/1_s']);
});

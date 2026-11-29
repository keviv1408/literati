import { playerError } from '@/lib/playerError';

it('uses stable public error codes without showing server diagnostics', () => {
  expect(playerError({ code: 'NOT_YOUR_TURN', message: 'private details' })).toBe('It is not your turn');
  expect(playerError({ status: 400, body: { code: 'INVALID_CARD', error: 'private details' } })).toBe('Invalid card');
});

it('recognizes legacy public messages while keeping unknown errors private', () => {
  expect(playerError(new Error('Invalid login credentials'))).toBe('Invalid login credentials');
  expect(playerError({ code: 'NOT_YOUR_TURN', message: 'Not your turn' })).toBe('Not your turn');
  expect(playerError('Lobby closed')).toBe('Lobby closed');
  expect(playerError(new Error('postgres password=secret stack trace'))).toBe('Something went wrong. Please try again.');
  expect(playerError({ error: '<script>alert(1)</script>' })).toBe('Something went wrong. Please try again.');
});

it.each(['Team 2 is full (max 3 players)', 'Team 1 is full (max 4 players)'])(
  'preserves the lobby capacity rejection: %s', message => {
    expect(playerError(message)).toBe(message);
  },
);

it('uses a translated caller fallback for uncoded errors', () => {
  expect(playerError(undefined, 'session.unreachable')).toBe('Could not reach the server.');
});

it.each([
  ['NO_HALF_SUIT_CARD', 'You must hold at least one card in that half-suit to ask for that card.'],
  ['INCOMPLETE_ASSIGNMENT', 'Declaration must assign all 6 cards.'],
  ['MISSING_CARDS', 'Please assign all 6 cards before declaring.'],
  ['LOCKED_CARD_REASSIGNED', 'Cards in your hand must be assigned to yourself.'],
  ['INVALID_BOT_SPEED', 'Please choose a valid bot speed.'],
])('keeps the public validation advice for %s without exposing server details', (code, expected) => {
  expect(playerError({ code, message: 'private diagnostic details' })).toBe(expected);
});

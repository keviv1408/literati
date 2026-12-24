import { act, fireEvent, render, screen, within } from '@testing-library/react';
import DraggableLobbyTeamColumns from '@/components/DraggableLobbyTeamColumns';
import { NO_SAFETY_STEPS, useSafety } from '@/contexts/SafetyContext';
import { i18n, type Language } from '@/lib/i18n';
import type { LobbyPlayer } from '@/types/lobby';

jest.mock('@/contexts/SafetyContext', () => ({ ...jest.requireActual('@/contexts/SafetyContext'), useSafety: jest.fn() }));

const block = jest.fn();
const unblock = jest.fn();
const openReport = jest.fn();
const onReassign = jest.fn();
const _safety = (...blocked: string[]) => jest.mocked(useSafety).mockReturnValue({ ...NO_SAFETY_STEPS, blocked: new Set(blocked), block, unblock, openReport });

function _seat(seatIndex: number, displayName: string, over: Partial<LobbyPlayer> = {}): LobbyPlayer {
  return { seatIndex, playerId: displayName.toLowerCase(), displayName, isBot: false, isHost: false, isCurrentUser: false, avatarId: 'avatar-1', ...over };
}
const seats = [
  _seat(0, 'Ada', { isHost: true, isCurrentUser: true }), _seat(1, 'Kim'), _seat(2, 'Clever Fox', { isBot: true }), _seat(3, 'Sam', { isReconnecting: true }), null, null,
];
const _lobby = (list: (LobbyPlayer | null)[] = seats, isHost = true) =>
  render(<DraggableLobbyTeamColumns playerCount={6} seats={list} isHost={isHost} roomCode="ABC123" onReassign={onReassign} />);

beforeEach(() => {
  jest.clearAllMocks();
  _safety();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

it('gives a button to every other person, and none to you or a bot', () => {
  _lobby();
  expect(screen.getAllByRole('button', { name: /^More about/ }).map(button => button.getAttribute('aria-label')))
    .toEqual(['More about Kim', 'More about Sam']);
});

it.each([true, false])('opens by touch without moving the seat (host %s)', isHost => {
  _lobby(seats, isHost);
  const more = screen.getByRole('button', { name: 'More about Kim' });
  jest.useFakeTimers();
  fireEvent.touchStart(more, { touches: [{ clientX: 5, clientY: 5 }] });
  act(() => { jest.advanceTimersByTime(400); });
  fireEvent.touchMove(more, { touches: [{ clientX: 80, clientY: 5 }] });
  fireEvent.touchEnd(more);
  jest.useRealTimers();
  fireEvent.click(more, { detail: 1 });
  expect(screen.getByRole('dialog', { name: 'Kim' })).toBeVisible();
  expect(onReassign).not.toHaveBeenCalled();
});

it('opens by keyboard without picking up or moving the seat', () => {
  _lobby();
  const more = screen.getByRole('button', { name: 'More about Kim' });
  more.focus();
  fireEvent.keyDown(more, { key: 'Enter' });
  // A browser turns Enter on a button into a click without a pointer.
  fireEvent.click(more, { detail: 0 });
  const menu = screen.getByRole('dialog', { name: 'Kim' });
  expect(within(menu).getByRole('button', { name: 'Close' })).toHaveFocus();
  fireEvent.click(within(menu).getByRole('button', { name: 'Close' }));
  expect(more).toHaveFocus();
  expect(onReassign).not.toHaveBeenCalled();
});

it('offers Block and Report for that person', () => {
  _lobby();
  fireEvent.click(screen.getByRole('button', { name: 'More about Kim' }));
  fireEvent.click(screen.getByRole('button', { name: 'Block Kim' }));
  expect(block).toHaveBeenCalledWith({ playerId: 'kim', name: 'Kim', roomCode: 'ABC123' });
  fireEvent.click(screen.getByRole('button', { name: 'Report Kim' }));
  expect(openReport).toHaveBeenCalledWith({ playerId: 'kim', name: 'Kim', roomCode: 'ABC123' });
});

it('tags a blocked player at their seat and offers Unblock', () => {
  _safety('kim');
  _lobby();
  expect(screen.getAllByText('Blocked')).toHaveLength(1);
  expect(screen.getByRole('button', { name: /^Kim.*Blocked$/ })).toHaveTextContent('Blocked');
  fireEvent.click(screen.getByRole('button', { name: 'More about Kim' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unblock Kim' }));
  expect(unblock).toHaveBeenCalledWith('kim');
});

it.each<Language>(['en', 'ja', 'fr', 'es', 'pt-BR'])('names every control in %s', async language => {
  await act(async () => { await i18n.changeLanguage(language); });
  const { container } = _lobby();
  const more = container.querySelector('li button[aria-haspopup="dialog"]')!;
  expect(more).toHaveAccessibleName(/Kim/);
  fireEvent.click(more);
  for (const button of within(screen.getByRole('dialog')).getAllByRole('button')) expect(button).toHaveAccessibleName(/^(?!.*safety\.).+$/);
});

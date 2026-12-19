/**
 * @jest-environment jsdom
 */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import GuestNameModal from '@/components/GuestNameModal';
import { GuestProvider, useGuest } from '@/contexts/GuestContext';
import { clearGuestSession } from '@/lib/guestSession';

const showModal = jest.fn(function (this: HTMLDialogElement) { this.open = true; });

beforeEach(() => {
  clearGuestSession();
  showModal.mockClear();
  // jsdom has no showModal, so the browser's inert background and Tab trap are checked by hand.
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

function Trigger() {
  const { openModal } = useGuest();
  return <button type="button" onClick={openModal}>Play now</button>;
}

function renderPrompt() {
  render(<GuestProvider><Trigger /><GuestNameModal /></GuestProvider>);
  return screen.getByRole('button', { name: 'Play now' });
}

it('opens the name prompt as a native modal dialog', async () => {
  const user = userEvent.setup();
  await user.click(renderPrompt());

  const dialog = screen.getByRole('dialog', { name: 'Welcome to Literati' });
  expect(dialog.tagName).toBe('DIALOG');
  expect(showModal).toHaveBeenCalledTimes(1);
  expect(dialog).toHaveProperty('open', true);
});

it('closes on Escape and returns focus to the trigger', async () => {
  const user = userEvent.setup();
  const trigger = renderPrompt();
  await user.click(trigger);
  await user.click(screen.getByRole('textbox', { name: 'Display Name' }));

  await user.keyboard('{Escape}');

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
});

it('submits on Enter and returns focus to the trigger', async () => {
  const user = userEvent.setup();
  const trigger = renderPrompt();
  await user.click(trigger);

  await user.type(screen.getByRole('textbox', { name: 'Display Name' }), 'Ada{Enter}');

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(JSON.parse(localStorage.getItem('literati_guest_session')!).displayName).toBe('Ada');
  expect(trigger).toHaveFocus();
});

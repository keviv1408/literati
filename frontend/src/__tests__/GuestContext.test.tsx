import { act, render, renderHook } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { GuestProvider, useGuest } from '@/contexts/GuestContext';
import { clearGuestSession, saveGuestSession } from '@/lib/guestSession';
import type { GuestSession } from '@/types/user';

beforeEach(clearGuestSession);

it.each(['', '  '])('keeps the recovery key when repairing a blank guest name %j and on a later rename', displayName => {
  const original = saveGuestSession('Ada');
  localStorage.setItem('literati_guest_session', JSON.stringify({ ...original, displayName }));

  const { result } = renderHook(useGuest, { wrapper: GuestProvider });
  expect(result.current.guestSession).toBeNull();
  act(() => { result.current.setGuestName('Lin'); });
  expect(result.current.guestSession).toEqual({ ...original, displayName: 'Lin' });
  act(() => { result.current.setGuestName('Ren'); });
  expect(result.current.guestSession).toEqual({ ...original, displayName: 'Ren' });
});

it('asks a guest who only played with bots for a name and keeps their key', async () => {
  const { result } = renderHook(useGuest, { wrapper: GuestProvider });
  act(() => { result.current.setGuestName('Guest', true); });
  const unnamed = result.current.guestSession!;
  expect(unnamed).toMatchObject({ displayName: 'Guest', placeholder: true });

  let named!: Promise<GuestSession | null>;
  act(() => { named = result.current.requireGuestName(); });
  expect(result.current.isModalOpen).toBe(true);
  act(() => { result.current.setGuestName('Ada'); });
  await expect(named).resolves.toEqual({ type: 'guest', displayName: 'Ada', sessionId: unnamed.sessionId, createdAt: unnamed.createdAt });
});

it('restores a saved guest after hydration without replacing the server markup', () => {
  function GuestName() {
    return <span>{useGuest().guestSession?.displayName ?? 'No guest'}</span>;
  }

  const view = <GuestProvider><GuestName /></GuestProvider>;
  const container = document.createElement('div');
  container.innerHTML = renderToString(view);
  const serverNode = container.firstChild;
  expect(container).toHaveTextContent('No guest');

  saveGuestSession('Ada');
  const onRecoverableError = jest.fn();
  render(view, { container, hydrate: true, onRecoverableError });
  expect(container.firstChild).toBe(serverNode);
  expect(container).toHaveTextContent('Ada');
  expect(onRecoverableError).not.toHaveBeenCalled();
});

it('settles all name requests on submit, dismissal and clear', async () => {
  const { result } = renderHook(useGuest, { wrapper: GuestProvider });
  function _requestNames() {
    const requests: Array<Promise<GuestSession | null>> = [];
    act(() => {
      requests.push(result.current.requireGuestName(), result.current.requireGuestName());
    });
    return Promise.all(requests);
  }

  const dismissed = _requestNames();
  act(() => result.current.closeModal());
  await expect(dismissed).resolves.toEqual([null, null]);

  const cleared = _requestNames();
  act(() => result.current.clearGuest());
  await expect(cleared).resolves.toEqual([null, null]);

  const submitted = _requestNames();
  expect(result.current.isModalOpen).toBe(true);
  act(() => { result.current.setGuestName('Ada'); });
  const guest = result.current.guestSession;
  expect(guest?.displayName).toBe('Ada');
  await expect(submitted).resolves.toEqual([guest, guest]);
  await expect(result.current.requireGuestName()).resolves.toBe(guest);
  expect(result.current.isModalOpen).toBe(false);
});

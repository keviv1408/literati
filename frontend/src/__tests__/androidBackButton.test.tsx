import { act, render, screen } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import AndroidTemplate from '@/app/template.android';

type BackListener = (event: { canGoBack: boolean }) => void;

const mockListeners = new Set<BackListener>();
const mockMinimize = jest.fn();
jest.mock('@capacitor/app', () => ({
  App: {
    addListener: async (_event: string, listener: BackListener) => {
      mockListeners.add(listener);
      return { remove: async () => { mockListeners.delete(listener); } };
    },
    minimizeApp: async () => { mockMinimize(); },
  },
}));

const mockRouter = { replace: jest.fn() };
jest.mock('next/navigation', () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => mockRouter,
}));

// jsdom has no showModal.
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };
const historyBack = jest.spyOn(window.history, 'back').mockImplementation(() => {});

function pressBack(canGoBack = true) {
  act(() => { mockListeners.forEach(listener => listener({ canGoBack })); });
}

function show(path: string, children: React.ReactNode = null) {
  window.history.replaceState({}, '', path);
  return render(<AndroidTemplate>{children}</AndroidTemplate>);
}

function expectToStay() {
  expect(mockMinimize).not.toHaveBeenCalled();
  expect(historyBack).not.toHaveBeenCalled();
  expect(mockRouter.replace).not.toHaveBeenCalled();
}

function Dialog({ name, onCancel }: { name: string; onCancel?: (event: React.SyntheticEvent) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} aria-label={name} onCancel={onCancel} />;
}

afterEach(() => {
  jest.clearAllMocks();
  window.history.replaceState({}, '', '/');
});

it.each(['/', '/#lesson-3', '/?room='])('leaves the app from Home at %s, also after earlier pages', path => {
  show(path);
  pressBack(true);
  expect(mockMinimize).toHaveBeenCalledTimes(1);
  expect(historyBack).not.toHaveBeenCalled();
});

it.each(['/?room=ABC123', '/?game=ABC123', '/tutorial.html', '/settings.html?reward=avatar-14#collection', '/safety.html'])('goes one page back from %s', path => {
  show(path);
  pressBack(true);
  expect(historyBack).toHaveBeenCalledTimes(1);
  expect(mockMinimize).not.toHaveBeenCalled();
});

it('goes Home from a room that an invite opened, where no earlier page exists', () => {
  show('/?room=ABC123');
  pressBack(false);
  expect(mockRouter.replace).toHaveBeenCalledWith('/');
  expect(mockMinimize).not.toHaveBeenCalled();
});

it('closes the dialog on top first, one press at a time', () => {
  show('/?game=ABC123', <><Dialog name="rewards" /><Dialog name="rules" /></>);
  pressBack();
  expect(screen.queryByRole('dialog', { name: 'rules' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'rewards' })).toBeVisible();
  pressBack();
  expect(screen.queryByRole('dialog')).toBeNull();
  expectToStay();
  pressBack();
  expect(historyBack).toHaveBeenCalledTimes(1);
});

it('closes the dialog that opened last, wherever it stands in the page', () => {
  show('/', <><Dialog name="gift" /><Dialog name="create room" /></>);
  // A browser moves the focus into the dialog it opens.
  const gift = screen.getByRole('dialog', { name: 'gift' });
  gift.tabIndex = -1;
  gift.focus();
  pressBack();
  expect(screen.queryByRole('dialog', { name: 'gift' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'create room' })).toBeVisible();
  expectToStay();
});

it('lets go of a card that is being dragged', () => {
  // The drag library reads the code of the key, not its name.
  const drop = jest.fn((event: KeyboardEvent) => { if (event.code === 'Escape') event.preventDefault(); });
  document.addEventListener('keydown', drop);
  show('/?game=ABC123');
  pressBack();
  document.removeEventListener('keydown', drop);
  expectToStay();
});

it('keeps a dialog that refuses to close while it is busy', () => {
  show('/?room=ABC123', <Dialog name="closing" onCancel={event => event.preventDefault()} />);
  pressBack();
  expect(screen.getByRole('dialog', { name: 'closing' })).toBeVisible();
  expectToStay();
});

it('closes an open menu and nothing else', () => {
  function Menu() {
    const [open, setOpen] = useState(true);
    return <div onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
      <button type="button" aria-expanded={open}>Profile</button>
    </div>;
  }
  show('/', <Menu />);
  pressBack();
  expect(screen.getByRole('button', { name: 'Profile' })).toHaveAttribute('aria-expanded', 'false');
  expectToStay();
});

it('closes a tray that handles Escape itself', () => {
  function Tray() {
    const [open, setOpen] = useState(true);
    useEffect(() => {
      if (!open) return;
      const escape = (event: KeyboardEvent) => { event.preventDefault(); setOpen(false); };
      document.addEventListener('keydown', escape, true);
      return () => document.removeEventListener('keydown', escape, true);
    }, [open]);
    return open ? <p>Pick cards</p> : null;
  }
  show('/?game=ABC123', <Tray />);
  pressBack();
  expect(screen.queryByText('Pick cards')).toBeNull();
  expectToStay();
  pressBack();
  expect(historyBack).toHaveBeenCalledTimes(1);
});

it('stops listening with the page', async () => {
  const { unmount } = show('/');
  unmount();
  await act(async () => {});
  expect(mockListeners.size).toBe(0);
});

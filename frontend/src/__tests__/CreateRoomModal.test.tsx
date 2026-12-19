/**
 * @jest-environment jsdom
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Mock next/navigation
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

// Mock the API module
const mockCreateRoom = jest.fn();
jest.mock('@/lib/api', () => ({
  createRoom: (...args: unknown[]) => mockCreateRoom(...args),
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly body?: unknown
    ) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

jest.mock('@/contexts/GuestContext', () => ({
  useGuest: () => ({
    guestSession: {
      displayName: 'TestPlayer',
      sessionId: 'guest-session-123',
    },
  }),
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------

import CreateRoomModal, {
  getCreatedRoomCacheKey,
  cacheCreatedRoom,
  consumeCreatedRoom,
} from '@/components/CreateRoomModal';
import { ApiError } from '@/lib/api';
import type { Room } from '@/types/room';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MOCK_ROOM: Room = {
  id: 'room-uuid-1234',
  code: 'ABCD12',
  invite_code: 'abcdef1234567890',
  host_user_id: 'user-uuid-5678',
  player_count: 6,
  card_removal_variant: 'remove_7s',
  status: 'waiting',
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

function renderModal(props: Partial<React.ComponentProps<typeof CreateRoomModal>> = {}) {
  const onClose = jest.fn();
  const onHostConflict = jest.fn();
  return {
    onClose,
    onHostConflict,
    ...render(
      <CreateRoomModal
        open={true}
        displayName="TestPlayer"
        onClose={onClose}
        canCreate
        confirmLeaveSeat={false}
        onHostConflict={onHostConflict}
        {...props}
      />
    ),
  };
}

const showModal = jest.fn(function (this: HTMLDialogElement) { this.open = true; });

beforeEach(() => {
  showModal.mockClear();
  // jsdom has no showModal, so the browser's inert background and Tab trap are checked by hand.
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

// ---------------------------------------------------------------------------
// sessionStorage helper tests
// ---------------------------------------------------------------------------

describe('sessionStorage helpers', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('getCreatedRoomCacheKey returns uppercase-keyed string', () => {
    expect(getCreatedRoomCacheKey('abcd12')).toBe('literati_created_room_ABCD12');
    expect(getCreatedRoomCacheKey('ABCD12')).toBe('literati_created_room_ABCD12');
  });

  it('cacheCreatedRoom stores room under the correct key', () => {
    cacheCreatedRoom(MOCK_ROOM);
    const raw = sessionStorage.getItem('literati_created_room_ABCD12');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!);
    expect(parsed.code).toBe('ABCD12');
    expect(parsed.player_count).toBe(6);
  });

  it('consumeCreatedRoom returns the room and removes it from storage', () => {
    cacheCreatedRoom(MOCK_ROOM);
    const result = consumeCreatedRoom('ABCD12');
    expect(result).not.toBeNull();
    expect(result!.code).toBe('ABCD12');
    // Should be removed after consumption
    expect(sessionStorage.getItem('literati_created_room_ABCD12')).toBeNull();
  });

  it('consumeCreatedRoom is case-insensitive (normalises to uppercase)', () => {
    cacheCreatedRoom(MOCK_ROOM);
    const result = consumeCreatedRoom('abcd12');
    expect(result).not.toBeNull();
    expect(result!.code).toBe('ABCD12');
  });

  it('consumeCreatedRoom returns null when nothing is cached', () => {
    expect(consumeCreatedRoom('XXXXXX')).toBeNull();
  });

  it('consumeCreatedRoom returns null for corrupted JSON', () => {
    sessionStorage.setItem('literati_created_room_BADKEY', 'not-json{{{');
    expect(consumeCreatedRoom('BADKEY')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CreateRoomModal — form phase (pre-submit)
// ---------------------------------------------------------------------------

describe('CreateRoomModal — form phase', () => {
  it('renders the form with player count options', () => {
    renderModal();
    expect(screen.getByText('Create Private Room')).toBeDefined();
    expect(screen.getByLabelText('6 players')).toBeDefined();
    expect(screen.getByLabelText('8 players')).toBeDefined();
  });

  it('has no card variant picker', () => {
    renderModal();
    expect(screen.queryByText('Card Removal Variant')).toBeNull();
    expect(screen.queryByText('Remove 2s')).toBeNull();
    expect(screen.queryByText('Remove 8s')).toBeNull();
  });

  it('creates the room with 7s removed', async () => {
    mockCreateRoom.mockResolvedValue({ room: MOCK_ROOM });
    renderModal();
    await act(async () => {
      fireEvent.click(screen.getByText('Create Room'));
    });
    expect(mockCreateRoom.mock.lastCall?.[0]).toEqual({
      playerCount: 6,
      cardRemovalVariant: 'remove_7s',
    });
  });

  it('closes when Cancel button is clicked', () => {
    const { onClose } = renderModal();
    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected player count focused when keyboard Retry disappears', async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    function Picker() {
      const [checking, setChecking] = React.useState(false);
      return (
        <CreateRoomModal open displayName="TestPlayer" onClose={onClose} canCreate={false}
          confirmLeaveSeat={false} onHostConflict={jest.fn()}>
          {checking ? <p>Checking</p> : <button type="button" onClick={() => setChecking(true)}>Retry</button>}
        </CreateRoomModal>
      );
    }
    render(<Picker />);
    const eightPlayers = screen.getByRole('radio', { name: '8 players' });
    await user.click(eightPlayers);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(eightPlayers).toBeChecked();
    expect(eightPlayers).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes when overlay is clicked (form phase)', () => {
    const { onClose } = renderModal();
    // The overlay is aria-hidden; find it by its position (first child div)
    const backdrop = document.querySelector('[aria-hidden="true"]') as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows an API error and resets the form when reopened', async () => {
    mockCreateRoom.mockRejectedValueOnce(
      new ApiError(500, 'Server error')
    );
    const { onClose, rerender } = renderModal();
    fireEvent.click(screen.getByLabelText('8 players'));
    fireEvent.click(screen.getByText('Create Room'));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeDefined();
      expect(screen.getByText('Server error')).toBeDefined();
    });
    const props = { displayName: 'TestPlayer', onClose, canCreate: true, confirmLeaveSeat: false, onHostConflict: jest.fn() };
    rerender(<CreateRoomModal {...props} open={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<CreateRoomModal {...props} open />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('6 players')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Create Room' })).toBeEnabled();
  });

  it('opens as a native modal dialog with the selected count focused', () => {
    renderModal();
    const dialog = screen.getByRole('dialog', { name: 'Create Private Room' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio', { name: '6 players' })).toHaveFocus();
  });

  it('returns focus to the trigger on Escape', async () => {
    const user = userEvent.setup();
    function Home() {
      const [open, setOpen] = React.useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>Private Room</button>
        <CreateRoomModal open={open} displayName="TestPlayer" onClose={() => setOpen(false)} canCreate
          confirmLeaveSeat={false} onHostConflict={jest.fn()} />
      </>;
    }
    render(<Home />);
    const trigger = screen.getByRole('button', { name: 'Private Room' });
    await user.click(trigger);
    expect(screen.getByRole('radio', { name: '6 players' })).toHaveFocus();

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('ignores Escape while the room is being created', async () => {
    const user = userEvent.setup();
    mockCreateRoom.mockReturnValueOnce(new Promise(() => {}));
    const { onClose } = renderModal();
    await user.click(screen.getByRole('button', { name: 'Create Room' }));
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CreateRoomModal — success phase
// ---------------------------------------------------------------------------

describe('CreateRoomModal lobby entry', () => {
  it('opens the new lobby as soon as creation succeeds and caches its room', async () => {
    sessionStorage.clear();
    mockPush.mockClear();
    mockCreateRoom.mockResolvedValueOnce({ room: MOCK_ROOM });
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Create Room' }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/room/ABCD12'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(consumeCreatedRoom('ABCD12')).toEqual(MOCK_ROOM);
  });
});

// ---------------------------------------------------------------------------
// CreateRoomModal — 409 conflict handling
// ---------------------------------------------------------------------------

describe('CreateRoomModal — 409 conflict', () => {
  it.each([
    ['waiting', 'lobby'],
    ['in_progress', 'game'],
  ])('offers the existing %s room without navigating', async (status, destination) => {
    mockPush.mockClear();
    mockCreateRoom.mockRejectedValueOnce(new ApiError(409, 'Conflict', {
      existingRoom: { code: 'EXIST1', status },
    }));
    const { onClose, onHostConflict } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Create Room' }));
    await waitFor(() => expect(onHostConflict).toHaveBeenCalledWith({ code: 'EXIST1', destination }));
    expect(onClose).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

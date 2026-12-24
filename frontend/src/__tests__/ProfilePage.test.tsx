/**
 * @jest-environment jsdom
 *
 * (AC 50) — Public profile page at /profile/[username]
 *
 * Tests that the /profile/[username] page:
 * - Fetches profile data via getProfileByUsername
 * - Renders all required stats:
 * total games (gamesCompleted), win rate, total declarations, declaration success rate
 * - Shows appropriate loading and error states
 * - Shows a "not found" message on 404
 */

import React, { Suspense, act } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProfilePage from '@/app/profile/[username]/page';
import * as Account from '@/contexts/AccountContext';
import * as Safety from '@/contexts/SafetyContext';
import { saveGuestSession } from '@/lib/guestSession';
import { ApiError } from '@/lib/api';

// ── Mock next/navigation ──────────────────────────────────────────────────────
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

// ── Mock api.ts ───────────────────────────────────────────────────────────────
const mockGetProfileByUsername = jest.fn();
jest.mock('@/lib/api', () => ({
  getProfileByUsername: (...args: unknown[]) => mockGetProfileByUsername(...args),
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildProfile(overrides = {}) {
  return {
    userId: 'uuid-test',
    displayName: 'Alice',
    avatarId: null,
    wins: 10,
    losses: 5,
    gamesCompleted: 15,
    gamesPlayed: 15,
    declarationsCorrect: 6,
    declarationsIncorrect: 2,
    declarationsAttempted: 8,
    winRate: 0.667,
    ...overrides,
  };
}

// Wrap params in a Promise to match the page contract.
async function renderProfile(username = 'Alice') {
  const params = Promise.resolve({ username });
  await act(async () => {
    render(
      <Suspense fallback={<div data-testid="suspense-fallback" />}>
        <ProfilePage params={params} />
      </Suspense>
    );
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ProfilePage — /profile/[username]', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ── Loading state ──────────────────────────────────────────────────────────

  it('1. renders a loading spinner while fetching', async () => {
    // Never resolves during this test
    mockGetProfileByUsername.mockReturnValue(new Promise(() => {}));
    await renderProfile('Alice');

    // Spinner should be present
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByLabelText('Loading profile')).toBeTruthy();
  });

  // ── 404 / not-found state ─────────────────────────────────────────────────

  it('2. shows "Profile Not Found" when API returns 404', async () => {
    mockGetProfileByUsername.mockRejectedValue(new ApiError(404, 'Profile not found'));
    await renderProfile('nobody');

    await waitFor(() =>
      expect(screen.getByText('Profile Not Found')).toBeTruthy()
    );
    // Should show the username in the not-found message
    expect(screen.getByText(/nobody/i)).toBeTruthy();
  });

  // ── Error state ────────────────────────────────────────────────────────────

  it('3. shows error message for non-404 API errors', async () => {
    mockGetProfileByUsername.mockRejectedValue(
      new ApiError(500, 'Internal Server Error')
    );
    await renderProfile('Alice');

    await waitFor(() => {
      const alerts = screen.getAllByRole('alert');
      expect(alerts.length).toBeGreaterThan(0);
    });
  });

  it('4. shows generic error for unexpected errors', async () => {
    mockGetProfileByUsername.mockRejectedValue(new Error('Network failed'));
    await renderProfile('Alice');

    await waitFor(() => {
      const alerts = screen.getAllByRole('alert');
      expect(alerts.length).toBeGreaterThan(0);
    });
    // Generic fallback message
    expect(screen.getByText(/Error loading profile/i)).toBeTruthy();
  });

  // ── Successful render ──────────────────────────────────────────────────────

  it('5. renders the player display name as heading', async () => {
    mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile() });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
    expect(screen.getByRole('heading', { name: 'Alice' })).toBeTruthy();
  });

  it('6. renders the chosen avatar portrait', async () => {
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({ avatarId: 'avatar-2', displayName: 'Alice' }),
    });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
    expect(document.querySelector('img[src="/creatures/crab.webp"]')).toBeInTheDocument();
  });

  it('7. renders Games Completed stat', async () => {
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({ gamesCompleted: 15 }),
    });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByText('Games Completed')).toBeTruthy());
    expect(screen.getByText('15')).toBeTruthy();
  });

  it('8. renders Win Rate as percentage', async () => {
    // winRate 0.667 → "66.7%"
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({ winRate: 0.667 }),
    });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByText('Win Rate')).toBeTruthy());
    expect(screen.getByText('66.7%')).toBeTruthy();
  });

  it('9. renders Total Declarations (declarationsAttempted)', async () => {
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({ declarationsAttempted: 8 }),
    });
    await renderProfile('Alice');

    await waitFor(() =>
      expect(screen.getByText('Total Declarations')).toBeTruthy()
    );
    // Value 8 should appear somewhere in the card area
    const eights = screen.getAllByText('8');
    expect(eights.length).toBeGreaterThan(0);
  });

  it('10. renders Declaration Success Rate as percentage', async () => {
    // 6 correct out of 8 attempts = 75%
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({
        declarationsCorrect: 6,
        declarationsAttempted: 8,
      }),
    });
    await renderProfile('Alice');

    await waitFor(() =>
      expect(screen.getByText('Declaration Success Rate')).toBeTruthy()
    );
    expect(screen.getByText('75%')).toBeTruthy();
  });

  it('11. shows em-dash (—) for Declaration Success Rate when declarationsAttempted is 0', async () => {
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({
        declarationsCorrect: 0,
        declarationsIncorrect: 0,
        declarationsAttempted: 0,
      }),
    });
    await renderProfile('Alice');

    await waitFor(() =>
      expect(screen.getByText('Declaration Success Rate')).toBeTruthy()
    );
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('12. shows 100% success rate when all declarations are correct', async () => {
    mockGetProfileByUsername.mockResolvedValue({
      profile: buildProfile({
        declarationsCorrect: 4,
        declarationsIncorrect: 0,
        declarationsAttempted: 4,
      }),
    });
    await renderProfile('Alice');

    await waitFor(() =>
      expect(screen.getByText('Declaration Success Rate')).toBeTruthy()
    );
    expect(screen.getByText('100%')).toBeTruthy();
  });

  it('13. renders all 8 stat cards when profile loads', async () => {
    mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile() });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
    expect(screen.getByText('Games Completed')).toBeTruthy();
    expect(screen.getByText('Win Rate')).toBeTruthy();
    expect(screen.getByText('Wins')).toBeTruthy();
    expect(screen.getByText('Losses')).toBeTruthy();
    expect(screen.getByText('Total Declarations')).toBeTruthy();
    expect(screen.getByText('Declaration Success Rate')).toBeTruthy();
    expect(screen.getByText('Declarations Correct')).toBeTruthy();
    expect(screen.getByText('Declarations Incorrect')).toBeTruthy();
  });

  it('14. calls getProfileByUsername with the username param', async () => {
    mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile() });
    await renderProfile('Card%20Shark');

    await waitFor(() =>
      expect(mockGetProfileByUsername).toHaveBeenCalledWith('Card Shark')
    );
  });

  it('15. renders profile-page test id for layout verification', async () => {
    mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile() });
    await renderProfile('Alice');

    await waitFor(() => expect(screen.getByTestId('profile-page')).toBeTruthy());
  });

  describe('block and report', () => {
    const block = jest.fn();
    const openReport = jest.fn();
    let safety: jest.SpyInstance;
    beforeEach(() => {
      localStorage.clear();
      mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile() });
      safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, block, openReport });
    });
    afterEach(() => { safety.mockRestore(); localStorage.clear(); });

    it('offers both for the name on the page', async () => {
      saveGuestSession('Ada');
      await renderProfile('alice');
      fireEvent.click(screen.getByRole('button', { name: 'Report this name' }));
      expect(openReport).toHaveBeenCalledWith({ username: 'alice', name: 'Alice' });
      block.mockResolvedValueOnce(false);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Block Alice' })); });
      expect(block).toHaveBeenCalledWith({ username: 'alice', name: 'Alice' });
      expect(screen.queryByText('Blocked')).toBeNull();
    });

    it('shows a block, also one made from the report form', async () => {
      saveGuestSession('Ada');
      safety.mockReturnValue({ ...Safety.NO_SAFETY_STEPS, block, openReport, blocked: new Set(['alice']) });
      await renderProfile('alice');
      expect(screen.getByText('Blocked')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Block Alice' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Report this name' })).toBeTruthy();
    });

    it('sends the name from the address when the page shows another one', async () => {
      saveGuestSession('Ada');
      mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile({ displayName: 'Quiet Otter 41' }) });
      block.mockResolvedValue(true);
      await renderProfile('alice');
      fireEvent.click(screen.getByRole('button', { name: 'Report this name' }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Block Quiet Otter 41' })); });
      expect(openReport).toHaveBeenCalledWith({ username: 'alice', name: 'Quiet Otter 41' });
      expect(block).toHaveBeenCalledWith({ username: 'alice', name: 'Quiet Otter 41' });
    });

    it.each(['Alice', 'Quiet Otter 41'])('offers neither on your own profile, shown as %s', async shown => {
      const account = jest.spyOn(Account, 'useAccount').mockReturnValue({ session: { user: { id: 'me' } }, loading: false, displayName: 'Alice' } as ReturnType<typeof Account.useAccount>);
      mockGetProfileByUsername.mockResolvedValue({ profile: buildProfile({ displayName: shown }) });
      await renderProfile('aLiCe');
      expect(screen.getByRole('heading', { name: shown })).toBeVisible();
      expect(screen.queryByRole('button', { name: /Block|Report/ })).toBeNull();
      account.mockRestore();
    });

    it('offers neither to a visitor who has never played', async () => {
      await renderProfile('Alice');
      expect(screen.queryByRole('button', { name: /Block|Report/ })).toBeNull();
    });
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { useRoomSocket } from '@/hooks/useRoomSocket';
import { saveRoomMembership } from '@/lib/roomMembership';
import { useAccountProfile } from '@/contexts/AccountContext';
import * as Safety from '@/contexts/SafetyContext';
import AccountNicknameGate from '@/components/AccountNicknameGate';
import { ApiError } from '@/lib/api';

jest.mock('next/navigation', () => ({ usePathname: jest.fn(), useSearchParams: jest.fn() }));
jest.mock('@/contexts/AccountContext', () => ({ useAccountProfile: jest.fn(), useAccount: () => ({ session: { user: { id: 'member' }, access_token: 'account-token' } }) }));
jest.mock('@/hooks/useRoomSocket', () => ({ useRoomSocket: jest.fn() }));
jest.mock('@/components/AccountControls', () => () => null);
jest.mock('@/lib/safetyApi', () => ({
  ...jest.requireActual('@/lib/safetyApi'),
  getSuggestedNames: async () => ['Quiet Otter 41'],
}));

const profile = { display_name: 'Player-ab12cd34', nickname_suggestion: 'Old nickname', avatar_id: 'avatar-4', default_language: null };
const account = { profile, save: jest.fn(), retry: jest.fn(), failed: false };
const view = <AccountNicknameGate><button>Play</button></AccountNicknameGate>;

beforeEach(() => {
  localStorage.clear();
  account.save.mockClear();
  jest.mocked(usePathname).mockReturnValue('/room/ABC123');
  jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as ReturnType<typeof useSearchParams>);
  jest.mocked(useAccountProfile).mockReturnValue(account);
});

it('waits for the signed-in profile and keeps the invite pending until the nickname saves', async () => {
  jest.mocked(useAccountProfile).mockReturnValueOnce({ ...account, profile: null });
  const app = render(view);
  expect(screen.queryByText('Play')).toBeNull();
  app.rerender(<AccountNicknameGate><button>Play</button></AccountNicknameGate>);
  const field = screen.getByRole('textbox', { name: 'Your public nickname' });
  expect(field).toHaveValue('Old nickname');
  fireEvent.change(field, { target: { value: ' New Nick ' } });
  account.save.mockRejectedValueOnce(Error('temporary'));
  fireEvent.click(screen.getByRole('button', { name: 'Use this nickname' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save');
  expect(account.save).toHaveBeenCalledWith({ display_name: 'New Nick' });
  expect(screen.queryByText('Play')).toBeNull();

  jest.mocked(useAccountProfile).mockReturnValue({ ...account, profile: { ...profile, display_name: 'New Nick', nickname_suggestion: null } });
  app.rerender(<AccountNicknameGate><button>Play</button></AccountNicknameGate>);
  expect(screen.getByText('Play')).toBeVisible();
});

it('holds a returning guest’s lobby connection while they choose their account nickname', () => {
  saveRoomMembership('ABC123', 'previous-guest', 'host');
  render(view);
  expect(useRoomSocket).toHaveBeenCalledWith({ roomCode: 'ABC123', sessionId: 'member', bearerToken: 'account-token' });
  expect(screen.getByRole('textbox', { name: 'Your public nickname' })).toBeVisible();
  expect(screen.queryByText('Play')).toBeNull();
});

it('keeps guest play available without a profile', () => {
  jest.mocked(useAccountProfile).mockReturnValue(null);
  render(view);
  expect(screen.getByText('Play')).toBeVisible();
});

it.each(['/', '/room/ABC123', '/game/ABC123'])('allows play on %s when the signed-in profile lookup fails', path => {
  jest.mocked(usePathname).mockReturnValue(path);
  jest.mocked(useAccountProfile).mockReturnValue({ ...account, profile: null, failed: true });
  render(view);
  expect(screen.getByText('Play')).toBeVisible();
  expect(account.save).not.toHaveBeenCalled();
});

it('lets a retired link show its destination even with a pending nickname', () => {
  jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams('role=spectator') as ReturnType<typeof useSearchParams>);
  render(view);
  expect(screen.getByText('Play')).toBeVisible();
});

describe('with the safety answer', () => {
  let safety: jest.SpyInstance;
  function _safety(state: Partial<Safety.SafetyValue>) {
    const value = { needs: null, ageGroup: null, loading: false, ready: false, requireReady: jest.fn(async () => true),
      answer: jest.fn(async () => {}), refresh: jest.fn(async () => {}), ...state };
    safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, ...value });
    return value;
  }
  afterEach(() => { safety.mockRestore(); });

  it('asks for age and rules before the nickname, and opens no lobby connection yet', async () => {
    saveRoomMembership('ABC123', 'previous-guest', 'host');
    jest.mocked(useRoomSocket).mockClear();
    const { answer } = _safety({ needs: 'rules' });
    render(view);
    expect(screen.queryByRole('textbox', { name: 'Your public nickname' })).toBeNull();
    expect(useRoomSocket).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'How old are you?' }), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'I agree' }));
    await screen.findByRole('button', { name: 'I agree' });
    expect(answer).toHaveBeenCalledWith('adult');
  });

  it('opens no lobby connection while the account state is loading', () => {
    saveRoomMembership('ABC123', 'previous-guest', 'host');
    jest.mocked(useRoomSocket).mockClear();
    _safety({ loading: true });
    render(view);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(useRoomSocket).not.toHaveBeenCalled();
  });

  it.each([null, 'Old nickname'])('lets a teenager pick a name without a text field (suggestion %j)', async nickname_suggestion => {
    jest.mocked(useAccountProfile).mockReturnValue({ ...account, profile: { ...profile, nickname_suggestion } });
    account.save.mockResolvedValue(undefined);
    const { refresh } = _safety({ needs: 'name', ageGroup: '13_to_17' });
    render(view);
    expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Play')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use this name' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(account.save).toHaveBeenCalledWith({ display_name: 'Quiet Otter 41' });
  });

  it('shows a refused account one line and no form', () => {
    _safety({ needs: 'refused', ageGroup: 'under_13' });
    render(view);
    expect(screen.getByRole('heading')).toHaveTextContent("You can't play Literati.");
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Play')).toBeNull();
  });

  it('checks again when the account state never arrived', async () => {
    const { requireReady } = _safety({});
    render(view);
    await waitFor(() => expect(requireReady).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText("Couldn't check your account. Try again.")).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(requireReady).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['/game/ABC123', '', 'the profile'], ['/game/ABC123', '', 'the safety state'],
    ['/', 'game=ABC123', 'the profile'], ['/', 'game=ABC123', 'the safety state'],
  ])('mounts the game at %s?%s once when %s arrives first', (path, query, first) => {
    jest.mocked(usePathname).mockReturnValue(path);
    jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams(query) as ReturnType<typeof useSearchParams>);
    const steps: string[] = [];
    function Game() {
      useEffect(() => { steps.push('mount'); return () => { steps.push('unmount'); }; }, []);
      return <p>Hand</p>;
    }
    const none = { ...account, profile: null };
    const pending = { loading: true };
    const settled = { ageGroup: 'adult', ready: true } as const;
    const arrivals = [
      [none, pending],
      first === 'the profile' ? [account, pending] : [none, settled],
      [account, settled],
      [account, { ageGroup: '13_to_17', needs: 'name' }],
      [{ ...account, profile: { ...profile, nickname_suggestion: null } }, settled],
    ] as const;
    let app: ReturnType<typeof render> | undefined;
    for (const [member, state] of arrivals) {
      jest.mocked(useAccountProfile).mockReturnValue(member);
      _safety(state);
      const game = <AccountNicknameGate><Game /></AccountNicknameGate>;
      if (app) app.rerender(game);
      else app = render(game);
      expect(screen.getByText('Hand')).toBeVisible();
    }
    expect(steps).toEqual(['mount']);
  });

  it.each([['/game/ABC123', ''], ['/', 'game=ABC123']])('never covers a running game at %s?%s', (path, query) => {
    jest.mocked(usePathname).mockReturnValue(path);
    jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams(query) as ReturnType<typeof useSearchParams>);
    for (const state of [{ needs: 'rules' }, { needs: 'refused' }, { needs: 'name', ageGroup: '13_to_17' }, { loading: true }, {}] as const) {
      _safety(state);
      const app = render(view);
      expect(screen.getByText('Play')).toBeVisible();
      app.unmount();
      safety.mockRestore();
    }
  });
});

it('says when the server refuses the nickname', async () => {
  account.save.mockRejectedValueOnce(new ApiError(400, 'No', { code: 'text_refused' }));
  render(view);
  fireEvent.click(screen.getByRole('button', { name: 'Use this nickname' }));
  expect(await screen.findByRole('alert')).toHaveTextContent("You can't use that name. Try something else.");
});

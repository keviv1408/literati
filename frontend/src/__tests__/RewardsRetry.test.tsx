import { act, render, screen } from '@testing-library/react';
import { RewardsProvider, useRewards } from '@/contexts/RewardsContext';
import TranslationProvider from '@/components/TranslationProvider';
import { i18n } from '@/lib/i18n';
import * as legendaryVoice from '@/lib/legendaryVoice';
import { rewardRequest } from '@/lib/api';
import { receiptKeyPrefix } from '@/lib/rewardReceipts';

let mockGuest = false;
let mockProfile: { profile: { default_language: string } | null; failed: boolean } | null = null;
jest.mock('next/navigation', () => ({ useSelectedLayoutSegment: () => 'settings' }));

jest.mock('@/lib/api', () => ({ rewardRequest: jest.fn() }));
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: mockGuest ? null : { user: { id: 'owner' }, access_token: 'token' } }),
  useAccountProfile: () => mockProfile,
}));

const request = jest.mocked(rewardRequest);
const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  mockGuest = false;
  mockProfile = null;
  jest.useFakeTimers();
  request.mockReset().mockRejectedValue(new Error('offline'));
  localStorage.clear();
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('bounds progress reads and refreshes only for receipt storage changes', async () => {
  render(<RewardsProvider>table</RewardsProvider>);
  await advance(120000);
  expect(request).toHaveBeenCalledTimes(4);
  const notify = (key: string) => window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
  act(() => { notify('language'); });
  expect(request).toHaveBeenCalledTimes(4);
  act(() => { notify(receiptKeyPrefix + 'new'); });
  expect(request).toHaveBeenCalledTimes(5);
});

it('retains a pending receipt during backoff and settles it when the backend recovers', async () => {
  const key = receiptKeyPrefix + 'guest';
  localStorage.setItem(key, '1');
  render(<RewardsProvider>table</RewardsProvider>);
  await advance(5000);
  expect(request).toHaveBeenCalledTimes(2);
  await advance(9999);
  expect(request).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(key)).toBe('1');
  request.mockResolvedValueOnce({ settled: ['guest'], confirmed: 1, progress: { total: 1, unseen: [] } });
  await advance(1);
  expect(localStorage.getItem(key)).toBeNull();
});

it('bounds guest catalog retries with receipts pending and restores rewards on reconnect', async () => {
  mockGuest = true;
  localStorage.setItem(receiptKeyPrefix + 'guest', '1');
  function GuestProgress() {
    const { catalog, total } = useRewards();
    return <output>{total} / {catalog.find(item => item.id === 'avatar-14')?.games}</output>;
  }
  render(<RewardsProvider><GuestProgress /></RewardsProvider>);
  await advance(5000);
  expect(request).toHaveBeenCalledTimes(2);
  await advance(120000);
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('status')).toHaveTextContent('1 /');
  request.mockResolvedValueOnce([{ id: 'avatar-14', kind: 'avatar', games: 15 }]);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(request).toHaveBeenLastCalledWith('catalog', '');
  expect(screen.getByRole('status')).toHaveTextContent('1 / 15');
  expect(localStorage.getItem(receiptKeyPrefix + 'guest')).toBe('1');
});

it('waits for the profile language before the introduction and translates an open notice', async () => {
  void i18n.changeLanguage('en');
  mockProfile = { profile: null, failed: false };
  localStorage.setItem(receiptKeyPrefix + 'first', '1');
  localStorage.setItem(receiptKeyPrefix + 'second', '1');
  const play = jest.spyOn(legendaryVoice, 'playLegendaryVoice');
  const audio = jest.spyOn(window, 'Audio');
  request.mockResolvedValueOnce({
    confirmed: 2, settled: ['first', 'second'], progress: {
      total: 15, unseen: ['avatar-14'], catalog: [{ games: 15, id: 'avatar-14', kind: 'avatar' }],
    },
  }).mockResolvedValueOnce({ ids: ['avatar-14'] });
  const tree = () => <TranslationProvider><RewardsProvider>table</RewardsProvider></TranslationProvider>;
  const { rerender, unmount } = render(tree());
  await advance(100);
  expect(request).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  mockProfile = { profile: { default_language: 'ja' }, failed: false };
  rerender(tree());
  await advance(0);
  expect(screen.getByRole('status')).toHaveTextContent('2戦を保存しました · Mangoを獲得しました');
  expect(play).toHaveBeenCalledTimes(1);
  expect(audio).not.toHaveBeenCalled();
  await act(async () => { await i18n.changeLanguage('en'); });
  expect(screen.getByRole('status')).toHaveTextContent('2 games saved · Unlocked Mango');
  expect(play).toHaveBeenCalledTimes(1);
  unmount();
});

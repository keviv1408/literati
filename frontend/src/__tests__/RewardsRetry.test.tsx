import { act, render } from '@testing-library/react';
import { RewardsProvider } from '@/contexts/RewardsContext';
import { rewardRequest } from '@/lib/api';
import { receiptKeyPrefix } from '@/lib/rewardReceipts';

jest.mock('@/lib/api', () => ({ rewardRequest: jest.fn() }));
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: { user: { id: 'owner' }, access_token: 'token' } }),
  useAccountProfile: () => null,
}));

const request = jest.mocked(rewardRequest);
const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  jest.useFakeTimers();
  request.mockReset().mockRejectedValue(new Error('offline'));
  localStorage.clear();
});
afterEach(() => jest.useRealTimers());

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

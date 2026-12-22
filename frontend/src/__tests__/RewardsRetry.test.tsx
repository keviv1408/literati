import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { RewardsProvider, useRewards } from '@/contexts/RewardsContext';
import HomeRewards from '@/components/home/HomeRewards';
import RewardCollection from '@/components/RewardCollection';
import RewardGift from '@/components/RewardGift';
import RewardResults from '@/components/RewardResults';
import TranslationProvider from '@/components/TranslationProvider';
import { i18n } from '@/lib/i18n';
import * as gameAudio from '@/lib/audio';
import * as legendaryVoice from '@/lib/legendaryVoice';
import { rewardRequest } from '@/lib/api';
import { receiptKeyPrefix } from '@/lib/rewardReceipts';

let mockGuest = false;
let mockKeepsGuestSeat = false;
let mockAccountId = 'owner';
let mockProfile: { profile: { default_language: string } | null; failed: boolean } | null = null;
jest.mock('next/navigation', () => ({ useSelectedLayoutSegment: () => 'settings' }));

jest.mock('@/lib/api', () => ({ rewardRequest: jest.fn() }));
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({
    session: mockGuest ? null : { user: { id: mockAccountId }, access_token: 'token' }, keepsGuestSeat: mockKeepsGuestSeat,
  }),
  useAccountProfile: () => mockProfile,
}));

const request = jest.mocked(rewardRequest);
const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  mockGuest = false;
  mockKeepsGuestSeat = false;
  mockAccountId = 'owner';
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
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

it.each([60, 61])('shows the completed trail for a signed-in player after %i games', async total => {
  const catalog = [
    { id: 'avatar-15', kind: 'avatar', games: 40 },
    { id: 'one-square-of-garden', kind: 'deck', games: 50 },
    { id: 'avatar-16', kind: 'avatar', games: 60 },
  ];
  request.mockResolvedValue({
    total, catalog, owned: catalog.map(reward => reward.id), unseen: [],
    equipped: { avatarId: 'avatar-16', deckId: 'one-square-of-garden' },
  });
  render(<RewardsProvider><RewardResults token="token" guest={false} /></RewardsProvider>);
  await advance(0);
  expect(screen.getByText('Congratulations! You’ve unlocked every reward.')).toBeVisible();
  const trail = screen.getByRole('list', { name: 'Reward trail' });
  expect(within(trail).getAllByText('Collected')).toHaveLength(3);
  expect(within(trail).queryByText('Next unlock')).toBeNull();
});

it.each([30, 31])('shows the Saturday Morning thumbnail on the trail after %i games', async total => {
  const catalog = [
    { id: 'museum-of-small-disasters', kind: 'deck', games: 25 },
    { id: 'saturday-morning', kind: 'deck', games: 30 },
    { id: 'avatar-15', kind: 'avatar', games: 40 },
    { id: 'one-square-of-garden', kind: 'deck', games: 50 },
  ];
  request.mockResolvedValue({
    total, catalog, owned: ['museum-of-small-disasters', 'saturday-morning'], unseen: [],
    equipped: { avatarId: 'avatar-1', deckId: 'saturday-morning' },
  });
  render(<RewardsProvider><RewardResults token="token" guest={false} /></RewardsProvider>);
  await advance(0);
  const trail = screen.getByRole('list', { name: 'Reward trail' });
  const rows = within(trail).getAllByRole('listitem');
  const visibleGames = total === 30 ? [25, 30, 40] : [30, 40, 50];
  expect(rows).toHaveLength(visibleGames.length);
  rows.forEach((row, i) => expect(within(row).getByText(visibleGames[i] + ' games')).toBeVisible());
  const anime = within(trail).getByText('Saturday Morning').closest('li')!;
  expect(within(anime).getByText('Collected')).toBeVisible();
  const thumbnail = within(anime).getByLabelText('Q of Hearts');
  expect(thumbnail).toBeVisible();
  expect(within(anime).getAllByRole('img', { hidden: true })).toEqual([thumbnail]);
  const next = within(trail).getByText('Next unlock').closest('li')!;
  expect(within(next).getByText('40 games')).toBeVisible();
});

it('uses the same three-card fan for the Saturday Morning reveal and collection preview', async () => {
  const deck = { id: 'saturday-morning', kind: 'deck', games: 30 };
  request.mockResolvedValue({
    total: 30, catalog: [deck], owned: [deck.id], unseen: [deck.id],
    equipped: { avatarId: 'avatar-1', deckId: 'classic' },
  });
  render(<RewardsProvider><RewardResults token="token" guest={false} rewardRevision={0} /></RewardsProvider>);
  await advance(0);
  const gift = screen.getByRole('dialog');
  fireEvent.click(within(gift).getByRole('button', { name: 'Unwrap the deck' }));
  const fan = ['A of Spades', '7 of Diamonds', 'Q of Hearts'];
  const _cardNames = (container: HTMLElement) => within(container).getAllByRole('img', { hidden: true })
    .map(card => card.getAttribute('aria-label'));
  expect(_cardNames(gift)).toEqual(fan);
  fireEvent.click(within(gift).getByRole('button', { name: 'Collection' }));
  expect(_cardNames(screen.getByRole('region', { name: 'Preview Saturday Morning' }))).toEqual(fan);
  expect(_cardNames(screen.getByRole('button', { name: 'Preview Saturday Morning' }))).toEqual(['Q of Hearts']);
});

it.each([3, 4])('uses the finished game’s total of %i to decide whether to show a gift', async total => {
  const catalog = [
    { id: 'impossible-hotel', kind: 'deck', games: 1 },
    { id: 'last-train-home', kind: 'deck', games: 3 },
  ];
  const cached = {
    total: 1, catalog, owned: ['impossible-hotel'], unseen: ['impossible-hotel'],
    equipped: { deckId: 'classic', avatarId: 'avatar-1' },
  };
  function Match() {
    const { refresh } = useRewards();
    const [finish, setFinish] = useState<number>();
    return finish === undefined ? <button onClick={() => setFinish(refresh())}>Finish game</button>
      : <RewardResults token="token" guest={false} rewardRevision={finish} />;
  }
  request.mockResolvedValueOnce(cached);
  const tree = render(<RewardsProvider><Match /></RewardsProvider>);
  await advance(0);
  let finishRead!: (progress: typeof cached) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Finish game' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  const trail = within(screen.getByRole('list', { name: 'Reward trail' }));
  expect(trail.getByText('Impossible Hotel')).toBeVisible();
  expect(trail.getByText('Mystery deck')).toBeVisible();
  expect(trail.queryByText('Last Train Home')).toBeNull();
  const owned = catalog.map(row => row.id);
  const result = { ...cached, total, owned, unseen: owned };
  await act(async () => { finishRead(result); });
  if (total === 3) {
    expect(within(screen.getByRole('dialog')).getByText('3 games')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(request).toHaveBeenLastCalledWith('seen/last-train-home', 'token', 'POST');
  }
  expect(screen.queryByRole('dialog')).toBeNull();
  tree.unmount();
  request.mockResolvedValue(result);
  render(<RewardsProvider><RewardResults token="token" guest={false} /></RewardsProvider>);
  await advance(0);
  expect(screen.getByRole('list', { name: 'Reward trail' })).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('lets a player equip an earned legendary avatar that another room member is wearing', async () => {
  await i18n.changeLanguage('en');
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const progress = {
    equipped: { avatarId: 'avatar-1' }, unseen: [], owned: ['avatar-13'],
    catalog: [{ id: 'avatar-13', kind: 'avatar', games: 5 }],
  };
  request.mockResolvedValueOnce(progress);
  const select = jest.fn();
  render(<RewardsProvider>
    <RewardCollection roomAvatar="avatar-1" onAvatar={select} taken={['avatar-2', 'avatar-13']} />
  </RewardsProvider>);
  await advance(0);
  fireEvent.click(screen.getByText('Collection'));
  await advance(0);
  fireEvent.click(screen.getByRole('button', { name: 'Preview Fiddler crab' }));
  expect(screen.getByRole('button', { name: 'Taken' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Preview Sly' }));
  expect(play.mock.contexts.at(-1)).toHaveAttribute('src', '/sounds/table/en/sly/preview.mp3');
  expect(within(screen.getByRole('region', { name: 'Preview Sly' })).getByText(i18n.t('avatarRoles.sly'))).toBeVisible();
  request.mockResolvedValueOnce({ ...progress, equipped: { avatarId: 'avatar-13' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Equip' })); });
  expect(select).toHaveBeenCalledWith('avatar-13');
});

it.each([
  { kind: 'avatar', id: 'avatar-14', games: 15, name: 'Mango', fallback: 'Raccoon' },
  { kind: 'deck', id: 'monsoon-matchbox', games: 10, name: 'Monsoon Matchbox', fallback: 'Classic' },
] as const)('conceals a locked $kind opened by a direct link, before and after progress loads', async reward => {
  let finishRead!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  render(<RewardsProvider><RewardCollection initialReward={reward} /></RewardsProvider>);
  expect(screen.queryByText(reward.name)).toBeNull();
  expect(screen.queryByText(i18n.t('avatarRoles.mango'))).toBeNull();
  const progress = {
    total: 3, owned: [], unseen: [], catalog: [reward],
    equipped: { avatarId: 'avatar-1', deckId: 'classic' },
  };
  await act(async () => finishRead(progress));
  const mystery = screen.getByRole('button', { name: new RegExp('Mystery ' + reward.kind) });
  expect(mystery).toBeDisabled();
  expect(mystery).toHaveAccessibleName(expect.stringContaining(reward.games + ' games'));
  expect(mystery.querySelector('[data-mode="locked"]')).toBeVisible();
  mystery.focus();
  expect(mystery).not.toHaveFocus();
  fireEvent.click(mystery);
  fireEvent.keyDown(mystery, { key: 'Enter' });
  fireEvent.keyUp(mystery, { key: ' ' });
  expect(screen.getByRole('region', { name: 'Preview ' + reward.fallback })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Preview ' + reward.name })).toBeNull();
  expect(screen.queryByText(reward.name)).toBeNull();
  expect(screen.queryByText(i18n.t('avatarRoles.mango'))).toBeNull();
  expect(play).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);

  request.mockResolvedValueOnce({ ...progress, total: reward.games, owned: [reward.id] });
  await act(async () => { window.dispatchEvent(new Event('online')); });
  const earned = screen.getByRole('region', { name: 'Preview ' + reward.name });
  expect(within(earned).getByRole('button', { name: 'Equip' })).toBeEnabled();
  expect(play).not.toHaveBeenCalled();
});

it('lets a guest preview a reached avatar and sign in to claim it while the next avatar stays hidden', async () => {
  mockGuest = true;
  localStorage.setItem(receiptKeyPrefix + 'first', '1');
  const sly = { id: 'avatar-13', kind: 'avatar' as const, games: 1 };
  request.mockResolvedValueOnce([sly, { id: 'avatar-14', kind: 'avatar', games: 2 }]);
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const select = jest.fn();
  render(<RewardsProvider><RewardCollection initialReward={sly} onAvatar={select} /></RewardsProvider>);
  await advance(0);
  const preview = screen.getByRole('region', { name: 'Preview Sly' });
  expect(within(preview).getByText(i18n.t('avatarRoles.sly'))).toBeVisible();
  expect(within(preview).getByRole('button', { name: 'Sign in to equip' })).toBeVisible();
  expect(within(preview).queryByRole('button', { name: 'Equip' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview Sly' }));
  expect(play.mock.contexts.at(-1)).toHaveAttribute('src', '/sounds/table/en/sly/preview.mp3');
  expect(screen.getByRole('button', { name: /Mystery avatar/ })).toBeDisabled();
  expect(screen.queryByText('Mango')).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it('shows no empty trail to a guest whose rewards went to the account they signed in to', async () => {
  mockGuest = true;
  mockKeepsGuestSeat = true;
  request.mockImplementation(async path => (path === 'catalog' ? [{ id: 'impossible-hotel', kind: 'deck', games: 1 }] : []) as never);
  render(<RewardsProvider><RewardResults guest token="guest-token" rewardRevision={0} /></RewardsProvider>);
  await advance(0);
  expect(screen.getByRole('status')).toHaveTextContent('Your rewards are on the home page.');
  expect(screen.queryByText('Reward trail')).toBeNull();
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
  expect(request).toHaveBeenLastCalledWith('catalog', '', 'GET', undefined, expect.any(Function));
  expect(screen.getByRole('status')).toHaveTextContent('1 / 15');
  expect(localStorage.getItem(receiptKeyPrefix + 'guest')).toBe('1');
});

it('keeps gifts unseen during play and plays a translated introduction on request', async () => {
  void i18n.changeLanguage('en');
  mockProfile = { profile: null, failed: false };
  localStorage.setItem(receiptKeyPrefix + 'first', '1');
  const play = jest.spyOn(legendaryVoice, 'playLegendaryVoice');
  const audio = jest.spyOn(window, 'Audio');
  request.mockResolvedValueOnce({
    confirmed: 1, settled: ['first'], progress: {
      total: 15, unseen: ['avatar-14'], owned: ['avatar-14'], catalog: [{ games: 15, id: 'avatar-14', kind: 'avatar' }],
    },
  });
  function tree(home: boolean) {
    return <TranslationProvider><RewardsProvider>{home ? <HomeRewards /> : 'table'}</RewardsProvider></TranslationProvider>;
  }
  const { rerender } = render(tree(false));
  await advance(100);
  expect(request).not.toHaveBeenCalled();
  mockProfile = { profile: { default_language: 'ja' }, failed: false };
  rerender(tree(false));
  await advance(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  rerender(tree(true));
  request.mockResolvedValueOnce({ ids: ['avatar-14'] });
  fireEvent.click(screen.getByRole('button', { name: '仲間に会う' }));
  expect(request).toHaveBeenLastCalledWith('seen/avatar-14', 'token', 'POST');
  expect(screen.getByRole('heading', { name: 'Mango' })).toBeVisible();
  expect(screen.getByRole('dialog').querySelector('[data-take="unlock"] img:last-child'))
    .toHaveAttribute('src', '/creatures/story/mango-intro-v1.webp');
  expect(play).toHaveBeenCalledTimes(1);
  expect(audio).not.toHaveBeenCalled();
  await act(async () => { await i18n.changeLanguage('en'); });
  expect(screen.getByRole('dialog')).toHaveTextContent('you earned yourself a partner');
  expect(play).toHaveBeenCalledTimes(1);
  expect(within(screen.getByRole('dialog')).getByRole('link', { name: 'Collection' }))
    .toHaveAttribute('href', '/settings?reward=avatar-14#collection');
});

it('opens the collection of a gift inside the Android app', () => {
  process.env.NEXT_PUBLIC_BUILD_TARGET = 'android';
  try {
    render(<RewardGift reward={{ id: 'avatar-14', kind: 'avatar', games: 15 }} title="gift" onOpen={jest.fn()} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('link')).toHaveAttribute('href', '/settings.html?reward=avatar-14#collection');
  } finally {
    delete process.env.NEXT_PUBLIC_BUILD_TARGET;
  }
});

it.each(['Close', 'Unwrap the deck'])('remembers the first deck on %s while its save is offline', async action => {
  const cue = jest.spyOn(gameAudio, 'playRewardSound');
  const id = 'impossible-hotel';
  const firstGame = {
    total: 1, catalog: [{ id, kind: 'deck', games: 1 }], owned: [id], unseen: [id],
    equipped: { deckId: 'classic', avatarId: 'avatar-1' },
  };
  const home = <RewardsProvider><HomeRewards /></RewardsProvider>;
  request.mockResolvedValueOnce(firstGame);
  const first = render(home);
  await advance(0);
  expect(cue.mock.calls.map(([sound]) => sound)).toEqual(['popup']);
  fireEvent.click(screen.getByRole('button', { name: action }));
  const expected = action === 'Close' ? ['popup'] : ['popup', 'unwrap'];
  expect(cue.mock.calls.map(([sound]) => sound)).toEqual(expected);
  expect(request).toHaveBeenLastCalledWith('seen/' + id, 'token', 'POST');
  if (action === 'Unwrap the deck') {
    expect(screen.getByRole('heading', { name: 'Impossible Hotel' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  }
  expect(screen.queryByRole('dialog')).toBeNull();
  first.unmount();

  request.mockResolvedValueOnce(firstGame);
  const refreshed = render(home);
  await advance(0);
  expect(screen.getByRole('button', { name: 'Rewards', exact: true })).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request).toHaveBeenLastCalledWith('seen/' + id, 'token', 'POST');
  expect(cue.mock.calls.map(([sound]) => sound)).toEqual(expected);
  refreshed.unmount();

  mockAccountId = 'another-player';
  request.mockResolvedValueOnce(firstGame);
  render(home);
  await advance(0);
  expect(screen.getByRole('button', { name: 'Unwrap the deck' })).toBeVisible();
});

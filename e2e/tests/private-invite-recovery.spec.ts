import { expect, test, type Page } from '@playwright/test';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

async function _playerState(page: Page) {
  const seat = page.getByTestId('game-player-seat').filter({ has: page.getByTestId('you-pill') });
  const cards = page.getByTestId('card-hand').locator('[data-testid^="card-wrapper-"]');
  await expect(cards.first()).toBeVisible({ timeout: 30_000 });
  return {
    player: await seat.getAttribute('data-player-id'),
    index: await seat.getAttribute('data-seat-index'),
    cards: (await cards.evaluateAll(elements => elements.map(el => el.getAttribute('data-testid')!))).sort(),
  };
}

test('an invited player returns to their own seat and hand after closing the game', async ({ page: host, browser }) => {
  const invitee = await browser.newContext();
  await seedAnswer(invitee);
  try {
    await host.goto('/');
    await host.getByRole('button', { name: /Play now!/ }).click();
    await host.getByPlaceholder('e.g. CardShark99').fill('Invite Host');
    await host.getByRole('button', { name: 'Continue as Guest' }).click();
    await host.getByRole('button', { name: 'Create Room', exact: true }).click();
    await expect(host.getByTestId('lobby-player-count')).toHaveText(/^1\/6/, { timeout: 30_000 });
    // The browser's native share sheet is outside Playwright's control.
    await host.evaluate(() => {
      Object.defineProperty(navigator, 'share', {
        value: async (data: ShareData) => document.documentElement.setAttribute('data-shared-url', data.url ?? ''),
      });
    });
    await host.getByRole('button', { name: 'Invite friends' }).click();
    const inviteUrl = await host.locator('html').getAttribute('data-shared-url');
    if (!inviteUrl) throw new Error('The invitation did not include a URL');
    expect(inviteUrl).toBe(new URL('?invite=1', host.url()).href);

    const guest = await invitee.newPage();
    await guest.goto(inviteUrl, { waitUntil: 'domcontentloaded' });
    await guest.getByTestId('join-name-input').fill('Invite Guest');
    await guest.getByTestId('join-room-btn').click();
    await expect(host.getByTestId('lobby-player-count')).toHaveText(/^2\/6/, { timeout: 30_000 });
    const code = new URL(inviteUrl).pathname.split('/').pop();
    const roomLookup = '**/api/rooms/' + code;
    const release = Promise.withResolvers<void>();
    for (const page of [host, guest]) {
      await page.route(roomLookup, async route => {
        await release.promise;
        await route.continue();
      });
    }
    await host.getByTestId('start-game-btn').click();
    const [hostState, guestState] = await Promise.all([_playerState(host), _playerState(guest)])
      .finally(release.resolve);
    expect(hostState.cards).toHaveLength(8);
    expect(guestState.cards).toHaveLength(8);
    expect(guestState.player).toBeTruthy();
    expect(guestState.index).toBeTruthy();
    expect(guestState.player).not.toBe(hostState.player);
    expect(guestState.index).not.toBe(hostState.index);
    expect(guestState.cards.filter(card => hostState.cards.includes(card))).toEqual([]);

    const gameUrl = guest.url();
    await guest.close();
    const returning = await invitee.newPage();
    await returning.route(roomLookup, route => route.fulfill({ status: 503 }));
    const firstFailure = returning.waitForResponse(response => response.url().endsWith('/api/rooms/' + code) && response.status() === 503);
    await returning.goto(inviteUrl, { waitUntil: 'domcontentloaded' });
    await firstFailure;
    await expect(returning.getByTestId('reconnecting-screen')).toBeVisible();
    await expect(returning.getByTestId('connection-error-screen')).toHaveCount(0);
    await expect(returning.getByTestId('join-name-input')).toHaveCount(0);
    await returning.unroute(roomLookup);
    await expect.poll(() => _playerState(returning), { timeout: 30_000 }).toEqual(guestState);
    await returning.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => _playerState(returning), { timeout: 30_000 }).toEqual(guestState);

    const viewer = await browser.newPage();
    await seedAnswer(viewer.context());
    try {
      await viewer.goto(inviteUrl);
      await expect(viewer.getByRole('heading', { name: 'Game already started' })).toBeVisible();
      await expect(viewer.getByTestId('card-hand')).toHaveCount(0);
      await viewer.getByRole('button', { name: 'Back to Home' }).click();
      await expect(viewer).toHaveURL(new URL('/', inviteUrl).href);
      for (const url of [inviteUrl, gameUrl]) {
        const retired = new URL(url);
        retired.searchParams.set('spectate', '1');
        await viewer.goto(retired.href);
        await expect(viewer.getByRole('heading', { name: 'This page could not be found' })).toBeVisible();
        await expect(viewer.getByTestId('card-hand')).toHaveCount(0);
      }
    } finally {
      await viewer.close();
    }
  } finally {
    await invitee.close();
  }
});

test('public discovery and matchmaking are unavailable on web and API routes', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: /live games|matchmaking|spectate/i })).toHaveCount(0);
  for (const route of ['/live-games', '/matchmaking']) {
    const response = await page.goto(route);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'This page could not be found' })).toBeVisible();
  }
  for (const route of ['/api/live-games', '/api/matchmaking/queues']) {
    const response = await request.get('http://localhost:3012' + route);
    expect(response.status()).toBe(404);
  }
});

import { expect, test } from '@playwright/test';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

test('a delayed room check offers Resume without changing the selected player count', async ({ page }) => {
  await page.goto('/');
  await page.locator('section:has(h1)').getByRole('button', { name: 'Play with bots' }).click();
  await expect(page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  const gameUrl = page.url();
  const roomCode = new URL(gameUrl).pathname.split('/').pop();

  const lookup = Promise.withResolvers<void>();
  await page.route('**/api/rooms/return', async route => {
    await lookup.promise;
    await route.continue();
  });
  try {
    const requested = page.waitForRequest('**/api/rooms/return');
    await page.goto('/');
    await requested;
    await page.getByRole('button', { name: /Play now!/ }).click();
    // Somebody who only played with bots has no name of their own yet.
    await page.getByPlaceholder('e.g. CardShark99').fill('Home Host');
    await page.getByRole('button', { name: 'Continue as Guest' }).click();
    const picker = page.getByRole('dialog', { name: 'Create Private Room' });
    const eightPlayers = picker.getByRole('radio', { name: '8 players' });
    await picker.locator('label').filter({ has: page.getByRole('radio', { name: '8 players' }) }).click();
    await expect(eightPlayers).toBeChecked();
    await expect(picker.getByRole('button', { name: 'Create Room', exact: true })).toBeDisabled();

    lookup.resolve();
    const resume = picker.getByRole('button', { name: `Resume game · ${roomCode}` });
    await expect(resume).toBeVisible();
    await expect(eightPlayers).toBeChecked();
    await expect(picker.getByRole('button', { name: 'Create Room', exact: true })).toBeDisabled();
    await expect(page).toHaveURL(/\/$/);
    await resume.click();
    await expect(page).toHaveURL(gameUrl);
    await expect(page.getByTestId('player-hand-area')).toBeVisible();
  } finally {
    lookup.resolve();
  }
});

test('a guest seats with the retried Create credential and validates again on reload', async ({ page }) => {
  const checked = page.waitForResponse('**/api/rooms/return');
  await page.goto('/');
  await page.getByRole('button', { name: /Play now!/ }).click();
  await page.getByPlaceholder('e.g. CardShark99').fill('Home Host');
  await page.getByRole('button', { name: 'Continue as Guest' }).click();
  const response = await checked;
  expect(response.ok()).toBe(true);
  const expired = await page.evaluate(async origin => {
    const { token } = JSON.parse(localStorage.getItem('literati_backend_token')!);
    return (await fetch(new URL('/api/auth/guest', origin), {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    })).status;
  }, response.url());
  expect(expired).toBe(200);

  const validation = Promise.withResolvers<void>();
  let validations = 0;
  await page.route('**/api/auth/me', async route => {
    validations++;
    await validation.promise;
    await route.continue();
  });
  const attempts: number[] = [];
  page.on('response', res => {
    if (new URL(res.url()).pathname === '/api/rooms' && res.request().method() === 'POST') attempts.push(res.status());
  });
  try {
    await page.getByRole('button', { name: 'Create Room', exact: true }).click();
    await expect(page.getByTestId('start-game-btn')).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
    expect(attempts).toEqual([401, 201]);
    expect(validations).toBe(0);

    const validating = page.waitForRequest('**/api/auth/me');
    await page.reload();
    await validating;
    await expect(page.getByTestId('start-game-btn')).toHaveCount(0);
    validation.resolve();
    await expect(page.getByTestId('start-game-btn')).toBeEnabled();
    await expect(page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
  } finally {
    validation.resolve();
  }
});

test('Play prompts a guest with a missing name and restores their hosted lobby', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Play now!/ }).click();
  await page.getByPlaceholder('e.g. CardShark99').fill('Original Host');
  await page.getByRole('button', { name: 'Continue as Guest' }).click();
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  await expect(page.getByTestId('start-game-btn')).toBeEnabled({ timeout: 30_000 });
  const lobby = page.url();
  const code = new URL(lobby).pathname.split('/').pop();
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('literati_guest_session')!);
    localStorage.setItem('literati_guest_session', JSON.stringify({ ...saved, displayName: '  ' }));
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Play now!/ }).click();
  await page.getByPlaceholder('e.g. CardShark99').fill('Returning Host');
  await page.getByRole('button', { name: 'Continue as Guest' }).click();
  const picker = page.getByRole('dialog', { name: 'Create Private Room' });
  await picker.getByRole('button', { name: `Return to lobby · ${code}` }).click();
  await expect(page).toHaveURL(lobby);
  await expect(page.getByTestId('start-game-btn')).toBeEnabled();
  await expect(page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
});

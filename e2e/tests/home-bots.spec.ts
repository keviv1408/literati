import { expect, test } from '@playwright/test';
import { expectSeatsToFit } from './helpers/table-layout';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

test('the table guide starts a hand with five Hard bots', async ({ page }) => {
  let difficulty: string | undefined;
  const rosters: { isBot: boolean }[][] = [];
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/game/')) return;
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === 'game_init') {
        rosters.push(message.players);
        difficulty = message.gameState.botDifficulty;
      }
    });
  });

  await page.setViewportSize({ width: 1131, height: 690 });
  await page.goto('/#full-tutorial');
  await page.locator('#full-tutorial').getByRole('button', { name: 'Play with bots' }).click();
  await expect(page).toHaveURL(/\/game\/[A-Z0-9]{6}$/, { timeout: 30_000 });
  await expect(page.getByTestId('player-hand-area')).toBeVisible();
  await expect.poll(() => difficulty).toBe('hard');
  expect(rosters.at(-1)).toHaveLength(6);
  expect(rosters.at(-1)?.filter(player => player.isBot)).toHaveLength(5);
  await expectSeatsToFit(page, 6);
});

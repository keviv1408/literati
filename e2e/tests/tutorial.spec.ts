import { expect, test } from '@playwright/test';

test('the intro waits for the learner before Maya asks Raj for the queen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  const gotIt = intro.getByRole('button', { name: 'Got it' });
  const banner = page.getByLabel('Last move', { exact: true });

  await expect(intro).toBeVisible();
  await page.clock.fastForward(15_000);
  await expect(banner).toHaveCount(0);
  await intro.getByRole('button', { name: 'Raj', exact: true }).click();
  await expect(gotIt).toBeDisabled();
  await intro.getByRole('button', { name: 'Maya', exact: true }).click();
  await gotIt.click();
  await intro.getByRole('button', { name: 'High Clubs' }).click();
  await expect(intro.getByRole('img', { name: 'Q of Clubs' })).toBeVisible();
  await gotIt.click();
  await intro.getByRole('button', { name: 'Ask for Q♣' }).click();
  await gotIt.click();

  await page.clock.fastForward(8_000);
  await expect(banner).toHaveCount(0);
  await page.clock.fastForward(2_000);
  await expect(banner).toContainText('Maya asked Raj for Q♣ - ?');
  await page.clock.fastForward(1_400);
  await expect(banner).toContainText('got it');
  await page.clock.fastForward(7_600);
  await expect(page.getByTestId('card-flight-animation')).toBeAttached();
  await page.clock.fastForward(2_000);
  await expect(page.getByRole('navigation', { name: 'Practice lessons' })).toBeVisible();
  await expect(page.locator('[data-player-id="maya"]').getByTestId('card-count-badge')).toHaveText('4');
  await expect(page.locator('[data-player-id="raj"]').getByTestId('card-count-badge')).toHaveText('2');
  await page.clock.fastForward(20_000);
  await expect(banner).toContainText('Maya asked Raj for Q♣ — got it');

  await page.getByRole('button', { name: 'Signaling', exact: true }).click();
  await page.getByRole('button', { name: 'High Clubs', exact: true }).click();
  await page.getByRole('button', { name: 'Select Q♣' }).click();
  await page.getByRole('button', { name: 'Raj, ask target' }).click();
  await expect(banner).toContainText('You asked Raj for Q♣ - ?');
  await page.clock.fastForward(1_400);
  await expect(banner).toContainText('You asked Raj for Q♣ — denied');
});

import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test('each half-suit button shows its six cards', async ({ page }) => {
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  await intro.getByRole('button', { name: 'Got it' }).tap();
  const sets = intro.getByRole('group', { name: 'Half-suits', exact: true });
  await expect(sets.getByRole('button')).toHaveCount(8);
  for (const tier of ['Low', 'High']) {
    const ranks = tier === 'Low' ? ['A', '2', '3', '4', '5', '6'] : ['8', '9', '10', 'J', 'Q', 'K'];
    for (const suit of ['Clubs', 'Diamonds', 'Spades', 'Hearts']) {
      const name = `${tier} ${suit}`;
      await sets.getByRole('button', { name, exact: true }).tap();
      await expect(sets.getByRole('button', { pressed: true })).toHaveAccessibleName(name);
      const cards = intro.getByRole('figure', { name }).getByRole('img');
      await expect(cards).toHaveCount(6);
      for (const [index, rank] of ranks.entries()) {
        await expect(cards.nth(index)).toHaveAccessibleName(`${rank} of ${suit}`);
      }
    }
  }
});

test('Got it advances every intro slide without choosing an answer', async ({ page }) => {
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  const gotIt = intro.getByRole('button', { name: 'Got it' });
  for (const title of ['Meet your team', 'Find a half-suit', 'What can Maya ask for?']) {
    await expect(intro.getByRole('heading', { name: title })).toBeVisible();
    await expect(gotIt).toBeEnabled();
    await gotIt.tap();
  }
  await expect(intro).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Follow the queen' })).toBeVisible();
});

test('the intro waits for the learner before Maya asks Raj for the queen', async ({ page }) => {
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
  await expect(intro.getByRole('status')).toContainText('Raj is an opponent');
  await expect(gotIt).toBeEnabled();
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

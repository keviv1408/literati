import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test('each half-suit button shows its six cards', async ({ page }) => {
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  await intro.getByRole('button', { name: 'Got it' }).tap();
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
  for (const title of ['Literature: a game of memory and fun', 'Meet your team', 'What’s a half-suit?']) {
    await expect(intro.getByRole('heading', { name: title })).toBeVisible();
    await gotIt.tap();
  }
  await expect(intro.getByRole('heading', { name: 'What can Maya ask for?' })).toBeVisible();
  await intro.getByRole('button', { name: 'Try asking in a game' }).tap();
  await expect(page.getByRole('dialog', { name: 'Practice hand' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Low Diamonds', exact: true })).toBeEnabled();
});

test('learns the base-card rule, then asks and declares in face-up practice', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await page.goto('/#full-tutorial');
  await page.getByRole('link', { name: 'Start the tutorial' }).click();
  const tutorial = page.getByRole('dialog');
  const button = (name: string) => tutorial.getByRole('button', { name, exact: true });
  await button('Got it').tap();
  await button('Maya').tap();
  await expect(tutorial.getByRole('status')).toContainText('Maya is an opponent');
  await button('Raj').tap();
  await expect(tutorial.getByRole('status')).toContainText('You, Raj and Ana');
  await button('Got it').tap();
  await button('Got it').tap();
  const hand = tutorial.getByRole('figure', { name: 'Your hand' });
  for (const name of ['3 of Hearts', 'J of Clubs', 'Q of Clubs']) {
    await expect(hand.getByRole('img', { name, exact: true })).toBeVisible();
  }
  for (const [card, feedback] of [
    ['10♦', 'base card'], ['3♥', 'already hold 3♥'], ['8♣', 'any High Club'], ['9♣', 'any High Club'],
  ]) {
    await button(`Ask for ${card}`).tap();
    await expect(tutorial.getByRole('status')).toContainText(feedback);
  }
  await button('Try asking in a game').tap();
  await expect(tutorial.getByText('Face-up practice')).toBeVisible();
  const banner = tutorial.getByLabel('Last move', { exact: true });
  async function ask(card: string, target: string) {
    await button('Low Diamonds').tap();
    await button(`Select ${card}`).tap();
    await tutorial.getByRole('button', { name: new RegExp(target + ', ask target') }).tap();
  }
  async function watch(askText: string, success: boolean) {
    await expect(banner).toContainText(askText + ' - ?');
    await page.clock.fastForward(1_400);
    await expect(banner).toContainText(success ? 'got it' : 'denied');
    await page.clock.fastForward(400);
    await expect(tutorial.getByTestId(success ? 'card-flight-animation' : 'ask-denied-animation')).toBeAttached();
    await page.clock.fastForward(success ? 2_000 : 1_750);
  }
  await ask('6♦', 'Maya');
  await watch('You asked Maya for 6♦', true);
  await ask('2♦', 'Lin');
  await watch('You asked Lin for 2♦', false);
  await page.clock.fastForward(450);
  await watch('Lin asked Raj for 9♣', true);
  await page.clock.fastForward(200);
  await watch('Lin asked You for 8♣', false);
  await tutorial.getByRole('radio', { name: 'Declare' }).tap();
  await button('Low Diamonds').tap();
  for (const [card, player] of [['2♦', 'Ana'], ['4♦', 'Raj']]) {
    await tutorial.getByRole('button', { name: new RegExp(card + '.*drag to a teammate') }).tap();
    await button('Assign selected card to ' + player).tap();
  }
  await button('Confirm').tap();
  await expect(tutorial.getByRole('heading', { name: 'One set, one point.' })).toBeVisible();
  await button('Return to home').tap();
  await expect(page).toHaveURL(/\/$/);
});

import { expect, test } from '@playwright/test';
import { expectSeatsToFit } from './helpers/table-layout';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test('laptop practice keeps every face-up hand clear of the other seats', async ({ page }) => {
  await page.setViewportSize({ width: 1510, height: 770 });
  await page.goto('/tutorial');
  for (const name of ['Lets Go!', 'Ana', 'Got it', 'Understood!', 'Try asking in a game', 'Low Diamonds']) {
    await page.getByRole('button', { name, exact: true }).click();
  }
  await expect(page.getByRole('group', { name: /face-up cards/ })).toHaveCount(5);
  await expectSeatsToFit(page, 6);
  await page.setViewportSize({ width: 1131, height: 690 });
  await expectSeatsToFit(page, 6);
  await page.getByRole('button', { name: 'Select 6♦', exact: true }).click();
  await page.getByRole('button', { name: /Maya, ask target/ }).click();
  const caption = page.getByTestId('ask-speech-bubble');
  await expect(caption).toBeVisible();
  const requested = await page.locator('.asked-card-leaf').boundingBox();
  expect((await caption.boundingBox())!.x).toBeGreaterThan(requested!.x + requested!.width);
  await expect(page.getByLabel('Last move', { exact: true })).toContainText('got it');
});

test('a chosen target stays clear of the face-up hands beside it on a phone', async ({ page }) => {
  await page.goto('/tutorial');
  for (const name of ['Lets Go!', 'Ana', 'Got it', 'Understood!', 'Try asking in a game', 'Low Diamonds']) {
    await page.getByRole('button', { name, exact: true }).tap();
  }
  await expectSeatsToFit(page, 6);
  await page.getByRole('button', { name: 'Select 6♦', exact: true }).tap();
  await expect(page.locator('[data-ask-targetable]')).toHaveCount(3);
  await expectSeatsToFit(page, 6);
  await page.getByRole('button', { name: /Maya, ask target/ }).tap();
  await expect(page.getByTestId('asked-ring')).toBeVisible();
  await expectSeatsToFit(page, 6);
});

test('Escape closes the cards to ask for, not the practice table', async ({ page }) => {
  await page.goto('/tutorial');
  for (const name of ['Lets Go!', 'Ana', 'Got it', 'Understood!', 'Try asking in a game', 'Low Diamonds']) {
    await page.getByRole('button', { name, exact: true }).tap();
  }
  const card = page.getByRole('button', { name: 'Select 6♦', exact: true });
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Low Diamonds', exact: true })).toBeVisible();
  await expectSeatsToFit(page, 6);
});

test('each half-suit button shows its six cards', async ({ page }) => {
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  await intro.getByRole('button', { name: 'Lets Go!' }).tap();
  await intro.getByRole('button', { name: 'Ana', exact: true }).tap();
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

test('Meet your team requires a teammate and the other slides advance freely', async ({ page }) => {
  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  const gotIt = intro.getByRole('button', { name: 'Got it' });
  await intro.getByRole('button', { name: 'Lets Go!' }).tap();
  const prompt = intro.getByText('Select your teammate to proceed.', { exact: true });
  await expect(prompt).toBeVisible();
  await expect(gotIt).toBeDisabled();
  await expect(gotIt).toHaveAccessibleDescription('Select your teammate to proceed.');
  await intro.getByRole('button', { name: 'Maya', exact: true }).tap();
  await expect(prompt).toBeVisible();
  await expect(gotIt).toBeDisabled();
  await intro.getByRole('button', { name: 'Ana', exact: true }).tap();
  await expect(prompt).toHaveCount(0);
  await expect(gotIt).toBeEnabled();
  await gotIt.tap();
  await expect(intro.getByRole('heading', { name: 'What’s a half-suit?' })).toBeVisible();
  await intro.getByRole('button', { name: 'Understood!' }).tap();
  await expect(intro.getByRole('heading', { name: 'What can you ask for?' })).toBeVisible();
  await expect(intro.getByText('Omar asked your teammate for J♣ and they said no. You have the J♣.', { exact: true })).toBeVisible();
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
  async function answer(name: string, correct: boolean, reason: string) {
    const pick = button(name);
    await pick.tap();
    await expect(tutorial.locator('button[data-correct]')).toHaveCount(1);
    await expect(pick).toHaveAttribute('data-correct', String(correct));
    await expect(pick).toHaveCSS('content', new RegExp(correct ? '✓' : '×'), { pseudo: 'after' });
    await expect(tutorial.getByRole('status')).toContainText(correct ? 'Correct.' : 'Incorrect.');
    await expect(pick).toHaveAccessibleDescription(new RegExp(reason));
  }
  await button('Lets Go!').tap();
  await expect(tutorial.locator('button[data-correct]')).toHaveCount(0);
  await answer('Maya', false, 'Maya is an opponent. Ask opponents for cards you don’t hold');
  await answer('Raj', true, 'You, Raj and Ana collect half-suits as a team. You can’t ask your teammates for cards.');
  await button('Got it').tap();
  await button('Understood!').tap();
  const hand = tutorial.getByRole('figure', { name: 'Your hand' });
  for (const name of ['3 of Hearts', 'J of Clubs', 'Q of Clubs']) {
    await expect(hand.getByRole('img', { name, exact: true })).toBeVisible();
  }
  await expect(tutorial.locator('button[data-correct]')).toHaveCount(0);
  await answer('Ask for 8♣', true, 'any High Club');
  await answer('Ask for 10♦', false, 'base card');
  await answer('Ask for 9♣', true, 'any High Club');
  await answer('Ask for 3♥', false, 'already hold 3♥');
  await button('Try asking in a game').tap();
  await expect(tutorial.getByText('Face-up practice')).toBeVisible();
  const banner = tutorial.getByLabel('Last move', { exact: true });
  async function ask(card: string, target: string) {
    await button('Low Diamonds').tap();
    await button(`Select ${card}`).tap();
    await tutorial.getByRole('button', { name: new RegExp(target + ', ask target') }).tap();
  }
  async function watch(askText: string, recipient: string, success: boolean) {
    await expect(banner).toContainText(askText + ' - ?');
    await expect(tutorial.locator(`[data-player-id="${recipient}"]`)).toHaveAccessibleName(/being asked/);
    await page.clock.fastForward(1_400);
    await expect(banner).toContainText(success ? 'got it' : 'denied');
    await page.clock.fastForward(success ? 1_600 : 400);
    const motion = tutorial.getByTestId(success ? 'card-flight-animation' : 'ask-denied-animation');
    await expect(motion).toBeAttached();
    await page.clock.fastForward(success ? 2_000 : 1_640);
    await expect(motion).toHaveCount(0);
    await expect(banner.locator('[data-ask-result]')).toHaveCount(1);
  }
  async function waitForLin(lastResult: string) {
    await expect(tutorial.locator('[data-active-turn="true"]')).toHaveAttribute('data-player-id', 'lin');
    await page.clock.fastForward(1_500);
    await expect(banner).toContainText(lastResult);
    await expect(tutorial.getByLabel('Requested cards')).toHaveCount(0);
    await page.clock.fastForward(500);
  }
  await ask('6♦', 'Maya');
  await watch('You asked Maya for 6♦', 'maya', true);
  await ask('2♦', 'Lin');
  await watch('You asked Lin for 2♦', 'lin', false);
  await waitForLin('You asked Lin for 2♦');
  await watch('Lin asked Raj for 9♣', 'raj', true);
  await waitForLin('Lin asked Raj for 9♣');
  await watch('Lin asked You for 8♣', 'you', false);
  await expect(tutorial.locator('[data-active-turn="true"]')).toHaveAttribute('data-player-id', 'you');
  await tutorial.getByRole('radio', { name: 'Declare' }).tap();
  await button('Low Diamonds').tap();
  async function assign(card: string, player: string) {
    await tutorial.getByRole('button', { name: new RegExp(card + '.*drag to a teammate') }).tap();
    await button('Assign selected card to ' + player).tap();
  }
  const reveal = tutorial.getByRole('region', { name: 'Declared cards by actual holder' });
  const recap = tutorial.getByRole('heading', { name: 'One set, one point.' });
  await assign('2♦', 'Raj');
  await assign('4♦', 'Raj');
  await button('Confirm').tap();
  await expect(tutorial.getByText(/Check who holds 2♦/)).toBeVisible();
  await expect(reveal).toHaveCount(0);
  const tray = tutorial.getByTestId('inline-declare-tray');
  await tray.getByRole('button', { name: /2♦, assigned to Raj/ }).tap();
  await button('Assign selected card to Ana').tap();
  await expect(tray.getByRole('button', { name: /2♦, assigned to Ana/ })).toBeVisible();
  await button('Confirm').tap();
  await expect(reveal).toContainText('6 of 6 correct');
  await expect(reveal).toContainText('Team 1 scores 1 point');
  await expect(tutorial.getByTestId('game-score')).toHaveText(/Us\s*4\s*·\s*2\s*Them/);
  await expect(reveal.getByRole('img')).toHaveCount(6);
  for (const [rank, holder] of [['A', 'You'], ['2', 'Ana'], ['3', 'You'], ['4', 'Raj'], ['5', 'You'], ['6', 'You']]) {
    const card = reveal.getByRole('listitem').filter({ has: page.getByRole('img', { name: rank + ' of Diamonds', exact: true }) });
    await expect(card).toBeVisible();
    await expect(card).toContainText(holder);
  }
  await page.clock.fastForward(6_000);
  await expect(reveal).toBeVisible();
  await expect(recap).toHaveCount(0);
  await page.clock.fastForward(1_000);
  await expect(recap).toBeVisible();
  await expect(reveal).toHaveCount(0);
  await expect(button('Return to home')).toBeFocused();
  await button('Return to home').tap();
  await expect(page).toHaveURL(/\/$/);
});

test('plays the asking and answering avatars in face-up practice', async ({ page }) => {
  const finished: string[] = [];
  page.on('console', message => {
    if (!message.text().startsWith('[table-voice] ')) return;
    const event = JSON.parse(message.text().slice('[table-voice] '.length));
    if (event.event === 'ended' && !event.interrupted) finished.push(event.clip);
  });

  await page.goto('/tutorial');
  const tutorial = page.getByRole('dialog');
  const button = (name: string) => tutorial.getByRole('button', { name, exact: true });
  await button('Lets Go!').tap();
  await button('Ana').tap();
  await button('Got it').tap();
  await button('Understood!').tap();
  await button('Try asking in a game').tap();
  await expect(tutorial.locator('.speech-avatar[data-story-portrait]')).toHaveCount(6);

  const playback = await page.evaluateHandle(() => {
    const counter = { starts: 0 };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      counter.starts++;
      start.apply(this, args);
    };
    return counter;
  });

  async function ask(card: string, target: string) {
    await button('Low Diamonds').tap();
    await button(`Select ${card}`).tap();
    await tutorial.getByRole('button', { name: new RegExp(target + ', ask target') }).tap();
  }

  await ask('6♦', 'Maya');
  await expect(tutorial.locator('canvas.story-pickup[data-creature="frog"]')).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => finished, { timeout: 10_000 }).toEqual([
    'frog/ask/6_d', expect.stringMatching(/^butterfly\/given\//),
  ]);
  await ask('2♦', 'Lin');
  await expect(tutorial.locator('[data-player-id="lin"] .story-denial img')).toHaveAttribute('src', /octopus-deny-v1\.webp$/, { timeout: 10_000 });
  await expect.poll(() => finished.slice(2), { timeout: 30_000 }).toEqual([
    'frog/ask/2_d', expect.stringMatching(/^octopus\/deny\//),
    'octopus/ask/9_c', expect.stringMatching(/^beetle\/given\//),
    'octopus/ask/8_c', expect.stringMatching(/^frog\/deny\//),
  ]);
  expect(await playback.evaluate(counter => counter.starts)).toBe(8);
});

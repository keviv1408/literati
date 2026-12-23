import { expect, test, type Page } from '@playwright/test';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

function _team(page: Page, team: number) {
  return page.getByRole('region', { name: `Team ${team} column` });
}

/** The cards a player can drag. Every other player also has a "More about ..." button in the same column. */
const _cards = (page: Page, team: number) => _team(page, team).getByRole('button', { name: /^(?!More about )/ });

async function _drag(page: Page, player: RegExp, team: number, opponent?: string) {
  await page.bringToFront();
  const card = page.getByRole('button', { name: player });
  const target = opponent ? _team(page, team).getByRole('button', { name: opponent, exact: true }) : _team(page, team).getByRole('heading');
  await card.scrollIntoViewIfNeeded();
  const start = (await card.boundingBox())!;
  const end = (await target.boundingBox())!;
  const x = start.x + start.width / 2;
  const y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y);
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });

  await page.mouse.up();
}

async function _createRoom(host: Page) {
  await host.goto('/');
  await host.getByRole('button', { name: /Play now!/ }).click();
  await host.getByPlaceholder('e.g. CardShark99').fill('Robin');
  await host.getByRole('button', { name: 'Continue as Guest' }).click();
  const dialog = host.getByRole('dialog', { name: 'Create Private Room' });
  const createRoom = dialog.getByRole('button', { name: 'Create Room', exact: true });
  for (const control of [createRoom, dialog.getByRole('button', { name: 'Cancel' })]) {
    await control.hover();
    await expect(control).toHaveCSS('cursor', 'pointer');
  }
  await createRoom.click();
  await expect(host.getByTestId('lobby-player-count')).toHaveText('1/6 seated');
}

test('hosts and guests move teams using their player cards', async ({ page: host, browser }) => {
  await _createRoom(host);
  const start = host.getByTestId('start-game-btn');
  await expect(start).toHaveText('Start with 5 bots');
  for (const button of [start, host.getByRole('button', { name: /Invite friends/i }),
    host.getByRole('button', { name: /Start the tutorial/i })]) {
    await expect(button).toHaveCSS('cursor', 'pointer');
  }
  await expect(host.getByRole('button', { name: /switch to team/i })).toHaveCount(0);
  const guest = await browser.newPage();
  await seedAnswer(guest.context());
  try {
    await guest.goto(host.url());
    await guest.getByTestId('join-name-input').fill('Finch');
    await guest.getByTestId('join-room-btn').click();
    await expect(_team(host, 2).getByText('Finch', { exact: true })).toBeVisible();

    await _drag(host, /^Robin, host, you$/, 2);
    await expect(_team(guest, 2).getByText('Robin', { exact: true })).toBeVisible();
    await expect(guest.getByRole('button', { name: /^Robin, host/ })).toHaveCount(0);

    const ownCard = _team(guest, 2).getByRole('button', { name: 'Finch, you' });
    await guest.bringToFront();
    await ownCard.press('Enter');
    await expect(_team(host, 1).getByText('Finch', { exact: true })).toBeVisible();

    await _drag(host, /^Finch$/, 2);
    await expect(_team(guest, 2).getByRole('button', { name: 'Finch, you' })).toBeVisible();
  } finally {
    await guest.close();
  }
});

test('only the host can swap two chosen players in a full lobby', async ({ page: host, browser }) => {
  await _createRoom(host);
  const guests: Page[] = [];
  try {
    for (const name of ['Finch', 'Owl', 'Fox', 'Jay', 'Lark']) {
      const guest = await browser.newPage();
      await seedAnswer(guest.context());
      guests.push(guest);
      await guest.goto(host.url());
      await guest.getByTestId('join-name-input').fill(name);
      await guest.getByTestId('join-room-btn').click();
      await expect(host.getByTestId('lobby-player-count')).toHaveText(`${guests.length + 1}/6 seated`, { ignoreCase: true });
    }
    const firstTeam = _cards(host, 1);
    const secondTeam = _cards(host, 2);
    await expect(firstTeam).toHaveCount(3);
    await expect(secondTeam).toHaveCount(3);
    const firstRoster = await firstTeam.allTextContents();
    const secondRoster = await secondTeam.allTextContents();
    await _drag(host, /^Robin, host, you$/, 2);
    await expect(firstTeam).toHaveText(firstRoster);
    await expect(secondTeam).toHaveText(secondRoster);
    await _drag(host, /^Robin, host, you$/, 2, 'Finch');
    for (const page of [host, ...guests]) {
      await expect(_team(page, 1).getByText('Finch', { exact: true })).toBeVisible();
      await expect(_team(page, 2).getByText('Robin', { exact: true })).toBeVisible();
      await expect(page.getByLabel('3 of 3 seats filled')).toHaveCount(2);
    }
    await expect(_cards(guests[0], 1)).toHaveCount(0);
  } finally {
    await Promise.all(guests.map(guest => guest.close()));
  }
});

/** A real touch: `hold` ms on the spot, then a move in small steps. */
async function _touch(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, hold: number) {
  const session = await page.context().newCDPSession(page);
  const send = (type: string, points: { x: number; y: number }[]) => session.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: points });
  await send('touchStart', [from]);
  await page.waitForTimeout(hold);
  for (let step = 1; step <= 12; step++) {
    await send('touchMove', [{ x: from.x + (to.x - from.x) * step / 12, y: from.y + (to.y - from.y) * step / 12 }]);
    await page.waitForTimeout(16);
  }
  await send('touchEnd', []);
  await session.detach();
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

  test('Start is on the first screen, a swipe on a player scrolls and a hold moves the player', async ({ page: host }) => {
    await _createRoom(host);
    await expect(host.getByTestId('start-game-btn')).toBeInViewport({ ratio: 1 });

    const card = host.getByRole('button', { name: /^Robin, host, you$/ });
    const centre = async () => {
      await card.evaluate(element => element.scrollIntoView({ block: 'center' }));
      await host.waitForTimeout(200);
      const box = (await card.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const team = async () => (await _team(host, 1).getByText('Robin', { exact: true }).count()) ? 1 : 2;
    const seated = await team();
    const start = await centre();
    const before = await host.evaluate(() => window.scrollY);
    await _touch(host, start, { x: 390 - start.x, y: start.y - 160 }, 0);
    await expect.poll(() => host.evaluate(() => window.scrollY)).toBeGreaterThan(before + 80);
    expect(await team()).toBe(seated);

    const held = await centre();
    await _touch(host, held, { x: 390 - held.x, y: held.y }, 350);
    await expect.poll(team).toBe(3 - seated);
  });

  test('two fast taps on Kick only ask, and the picture of a dragged player stays under the finger', async ({ page: host, browser }) => {
    await _createRoom(host);
    const guest = await browser.newPage();
    await seedAnswer(guest.context());
    try {
      await guest.goto(host.url());
      await guest.getByTestId('join-name-input').fill('Finch');
      await guest.getByTestId('join-room-btn').click();

      const kick = host.getByRole('button', { name: 'Kick Finch' });
      await kick.scrollIntoViewIfNeeded();
      const firstTap = (await kick.boundingBox())!;
      await kick.tap();
      const question = host.getByRole('alertdialog', { name: 'Kick Finch?' });
      const confirm = (await question.getByRole('button', { name: 'Kick', exact: true }).boundingBox())!;
      expect(confirm.x + confirm.width).toBeLessThan(firstTap.x);
      await question.getByRole('button', { name: 'Cancel' }).tap();

      const card = host.getByRole('button', { name: 'Finch', exact: true });
      await card.evaluate(element => element.scrollIntoView({ block: 'center' }));
      await host.waitForTimeout(200);
      const from = (await card.boundingBox())!;
      const finger = { x: from.x + from.width / 2, y: from.y + from.height / 2 - 30 };
      const session = await host.context().newCDPSession(host);
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: { x: number; y: number }[]) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', [{ x: finger.x, y: finger.y + 30 }]);
      await host.waitForTimeout(350);
      await touch('touchMove', [finger]);
      const picture = host.getByRole('listitem', { name: 'Finch', exact: true });
      await expect(picture).toBeVisible();
      const drawn = (await picture.boundingBox())!;
      expect(Math.abs(drawn.x + drawn.width / 2 - finger.x)).toBeLessThan(drawn.width / 2);
      expect(Math.abs(drawn.y + drawn.height / 2 - finger.y)).toBeLessThan(drawn.height / 2);
      await touch('touchEnd', []);
    } finally {
      await guest.close();
    }
  });
});

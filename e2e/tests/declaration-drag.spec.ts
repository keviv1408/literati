import { expect, test, type Locator, type Page } from '@playwright/test';

async function _openDeclaration(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('literati_guest_session', JSON.stringify({
      type: 'guest', displayName: 'Vivek', sessionId: 'declaration-player', createdAt: Date.now(),
    }));
    localStorage.setItem('literati_backend_token', JSON.stringify({
      token: 'declaration-test', displayName: 'Vivek', recoveryKey: 'declaration-player', expiresAt: Date.now() + 86_400_000,
    }));
  });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/rooms/DRAG01') return route.fulfill({ json: { room: {
      id: 'declaration-room', code: 'DRAG01', invite_code: '0123456789abcdef', host_user_id: null,
      player_count: 6, card_removal_variant: 'remove_7s', status: 'in_progress',
    } } });
    if (path === '/api/auth/me') return route.fulfill({ json: {
      isGuest: true, sessionId: 'player-0', displayName: 'Vivek', avatarId: 'avatar-4',
    } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/game\//, socket => {
    socket.onMessage(message => {
      const action = JSON.parse(String(message));
      if (action.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
      if (action.type === 'declare_suit') {
        const result = {
          declarerId: 'player-0', halfSuitId: action.halfSuitId, assignment: action.assignment,
          winningTeam: 2, lastMove: 'Vivek declared Low Spades — incorrect! Team 2 scores',
        };
        const actualHolders = {
          '1_s': 'player-0', '2_s': 'player-2', '3_s': 'player-5',
          '4_s': 'player-1', '5_s': 'player-1', '6_s': 'player-3',
        };
        socket.send(JSON.stringify({ type: 'declaration_result', ...result, correct: false, newTurnPlayerId: 'player-1' }));
        socket.send(JSON.stringify({ type: 'declarationFailed', ...result, actualHolders,
          wrongAssignmentDiffs: Object.entries(actualHolders)
            .filter(([card, holder]) => action.assignment[card] !== holder)
            .map(([card, actualPlayerId]) => ({ card, actualPlayerId, claimedPlayerId: action.assignment[card] })),
        }));
      }
    });
    socket.send(JSON.stringify({
      type: 'game_init', myPlayerId: 'player-0', myHand: ['1_s', '3_h', '5_d', '6_c'],
      players: ['Vivek', 'Ziggy', 'Pebble', 'Echo', 'Tango', 'Vega'].map((displayName, seatIndex) => ({
        playerId: `player-${seatIndex}`, displayName, avatarId: `avatar-${[4, 10, 6, 5, 2, 9][seatIndex]}`,
        teamId: seatIndex % 2 + 1, seatIndex, cardCount: seatIndex === 4 ? 0 : 4, isBot: seatIndex !== 0, isGuest: true,
      })),
      gameState: { status: 'active', currentTurnPlayerId: 'player-0', scores: { team1: 0, team2: 0 },
        lastMove: null, winner: null, tiebreakerWinner: null, declaredSuits: [] },
      variant: 'remove_7s', playerCount: 6,
    }));
  });
  await page.goto('/game/DRAG01');
  await page.getByTestId('toggle-declare').click();
  await page.getByRole('button', { name: 'Low Spades', exact: true }).click();
}

async function _declareLowSpades(page: Page) {
  await _openDeclaration(page);
  const tray = page.getByTestId('inline-declare-tray');
  for (const rank of [2, 3, 4, 5, 6]) {
    await tray.getByRole('button', { name: new RegExp(rank + '♠') }).click();
    await page.getByRole('button', { name: 'Assign selected card to Pebble' }).click();
  }
  await tray.getByRole('button', { name: 'Confirm' }).click();
  return page.getByRole('region', { name: 'Declared cards by actual holder' });
}

async function _bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected a visible declaration control');
  return box;
}

async function _dragTo(page: Page, card: Locator, destination: { x: number; y: number }, touch: boolean, onHover?: () => Promise<void>) {
  const box = await _bounds(card);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (touch) {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 12 }] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [destination] });
      await onHover?.();
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await session.detach();
    }
    return;
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 12, { steps: 3 });
  await page.mouse.move(destination.x, destination.y, { steps: 12 });
  await onHover?.();
  await page.mouse.up();
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width === 390 });

    test('compares missed declarations and groups the correct guesses by holder', async ({ page }) => {
      const reveal = await _declareLowSpades(page);
      await expect(reveal.getByRole('heading', { level: 2 })).toContainText('2 of 6 correct');
      await expect(reveal).toContainText('Team 2 scores 1 point');
      const misses = reveal.getByRole('table', { name: 'Missed cards' });
      await expect(misses.getByRole('columnheader')).toHaveText(['Card', 'You declared', 'Actual holder']);
      await expect(misses.getByRole('row', { name: /5 of Spades/ }).getByRole('cell')).toHaveText(['Pebble', 'Ziggy']);
      await expect(misses.getByRole('row', { name: /6 of Spades/ }).getByRole('cell')).toHaveText(['Pebble', 'Echo']);
      await expect(reveal.getByRole('listitem')).toHaveText(['A♠ → Held by You', '2♠ → Held by Pebble']);
      expect(await reveal.evaluate(panel => panel.scrollWidth === panel.clientWidth && panel.scrollHeight === panel.clientHeight)).toBe(true);
      const table = page.getByTestId('circular-game-table');
      const tableWithReveal = await _bounds(table);
      const panel = await _bounds(reveal);
      const center = { x: tableWithReveal.x + tableWithReveal.width / 2, y: tableWithReveal.y + tableWithReveal.height / 2 };
      expect(await reveal.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), center)).toBe(true);
      const hand = await _bounds(page.getByTestId('card-hand'));
      expect(panel.y + panel.height).toBeLessThanOrEqual(hand.y);
      await test.info().attach('declaration-result', { body: await page.screenshot(), contentType: 'image/png' });

      await expect(reveal).toBeHidden({ timeout: 10_000 });
      expect(await _bounds(table)).toEqual(tableWithReveal);
    });

    test('rejects empty seats and restores the card color when unassigned', async ({ page }) => {
      await _openDeclaration(page);
      const tray = page.getByTestId('inline-declare-tray');
      const card = tray.getByRole('button', { name: /2♠/ });
      const face = card.getByRole('img');
      const emptySeat = page.locator('[data-testid="declare-drop-seat"][data-player-id="player-4"]');
      const touch = viewport.width === 390;
      const tap = (locator: Locator) => touch ? locator.tap() : locator.click();
      const box = await _bounds(emptySeat);
      const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

      await expect(emptySeat).toHaveAttribute('aria-disabled', 'true');
      await tap(card);
      await expect(card).toHaveAttribute('aria-pressed', 'true');
      if (touch) await page.touchscreen.tap(center.x, center.y);
      else await page.mouse.click(center.x, center.y);
      await expect(tray).toContainText('1/6 assigned');
      await expect(card).toHaveAttribute('aria-pressed', 'true');

      await tap(page.getByRole('button', { name: 'Assign selected card to Pebble' }));
      await expect(face).toHaveCSS('filter', 'grayscale(1)');
      await expect(face).toHaveCSS('opacity', '0.5');
      await expect(tray).toContainText('2/6 assigned');
      await tap(page.getByRole('button', { name: /Unassign 2♠/ }));
      await expect(face).toHaveCSS('filter', 'none');
      await expect(face).toHaveCSS('opacity', '1');
      await expect(tray).toContainText('1/6 assigned');

      await _dragTo(page, card, center, touch);
      await expect(tray).toContainText('1/6 assigned');
    });

    test('a declaration accepts a seat-edge drop, survives a missed drop and cancels on an outside click', async ({ page }) => {
      await _openDeclaration(page);
      const tray = page.getByTestId('inline-declare-tray');
      const card = (rank: number) => tray.locator(`[data-card-id="${rank}_s"]`).first();
      const seat = page.locator('[data-testid="declare-drop-seat"][data-player-id="player-2"]');
      await expect(tray).toContainText('1/6 assigned');
      await expect(tray.getByText('Tap outside to cancel.')).toBeVisible();
      await expect(tray.getByRole('button', { name: 'Cancel Declaration' })).toHaveCount(0);
      await expect(tray.getByRole('img', { name: 'A♠ is fixed in your hand' }).locator('[role="img"]')).toHaveCSS('opacity', '0.5');
      await expect(card(2).getByRole('img')).toHaveCSS('opacity', '1');
      const originalPosition = await _bounds(card(3));

      const target = await _bounds(seat);
      const rightOfSeat = target.x + target.width + 6;
      const middleOfSeat = target.y + target.height / 2;
      const touch = viewport.width === 390;
      await _dragTo(page, card(2), { x: rightOfSeat, y: middleOfSeat }, touch, async () => {
        await expect(seat).toHaveAttribute('data-over', 'true');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      });
      await expect(tray).toContainText('2/6 assigned');
      await expect(tray).toContainText('Pebble');
      await expect.poll(async () => (await _bounds(card(3))).x).toBeCloseTo(originalPosition.x, 0);

      await _dragTo(page, card(3), { x: viewport.width / 2, y: viewport.height / 2 }, touch);
      await expect(tray).toContainText('2/6 assigned');
      await expect(tray).toContainText('Pebble');
      await expect(card(3)).toBeVisible();
      if (touch) await page.touchscreen.tap(viewport.width / 2, viewport.height / 2);
      else await page.mouse.click(viewport.width / 2, viewport.height / 2);
      await expect(tray).toBeHidden();
      await expect(page.getByTestId('toggle-ask')).toHaveAttribute('aria-checked', 'true');
      await page.getByTestId('toggle-declare').click();
      await page.getByRole('button', { name: 'Low Spades', exact: true }).click();
      await expect(tray).toContainText('1/6 assigned');
      const hints = tray.getByRole('button', { name: 'Hints' });
      await hints.click();
      await page.keyboard.press('Escape');
      await expect(hints).toHaveAttribute('aria-expanded', 'false');
      await page.keyboard.press('Escape');
      await expect(tray).toBeHidden();
    });
  });
}

test('keeps a tall declaration result scrollable over the table on a landscape phone', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const reveal = await _declareLowSpades(page);
  await expect(reveal).toBeVisible();
  const table = page.getByTestId('circular-game-table');
  const originalTable = await _bounds(table);
  const panel = await _bounds(reveal);
  const playArea = await _bounds(page.getByRole('main'));
  expect(panel.y).toBeGreaterThanOrEqual(playArea.y);
  expect(panel.y + panel.height).toBeLessThanOrEqual(playArea.y + playArea.height);
  expect(await reveal.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await reveal.getByRole('list').scrollIntoViewIfNeeded();
  await expect(reveal.getByRole('list')).toBeInViewport({ ratio: 1 });
  await expect(reveal).toBeHidden({ timeout: 10_000 });
  expect(await _bounds(table)).toEqual(originalTable);
});

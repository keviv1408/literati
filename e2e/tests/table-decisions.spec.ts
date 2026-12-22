import { expect, test, type Page } from '@playwright/test';
import { openFakeGame } from './helpers/fakeGame';
import { expectSeatsToFit } from './helpers/table-layout';

const SCREENS = [
  { width: 390, height: 844 }, { width: 320, height: 640 }, { width: 844, height: 390 },
  // A 1440 x 900 laptop at 200% browser zoom.
  { width: 720, height: 450 },
];
const EIGHT_GROUPS = ['3_h', '9_h', '2_c', '9_c', '4_d', '8_d', '1_s', '13_s'];

function _won(ours: string[], theirs: string[]) {
  const _suits = (ids: string[], teamId: 1 | 2) => ids.map(halfSuitId => ({ halfSuitId, teamId, declaredBy: 'player-0' }));
  return {
    declaredSuits: [..._suits(ours, 1), ..._suits(theirs, 2)], scores: { team1: ours.length, team2: theirs.length },
    tiebreakerWinner: ours.includes('high_d') ? 1 : theirs.includes('high_d') ? 2 : null,
  };
}

async function _declareLowSpades(page: Page) {
  await page.getByTestId('toggle-declare').click();
  await page.getByRole('button', { name: 'Low Spades', exact: true }).click();
  const tray = page.getByTestId('inline-declare-tray');
  for (const rank of [2, 3, 4, 5, 6]) {
    await tray.getByRole('button', { name: new RegExp(rank + '♠') }).click();
    await page.getByRole('button', { name: 'Assign selected card to Pebble' }).click();
  }
  await tray.getByRole('button', { name: 'Confirm' }).click();
}

for (const viewport of SCREENS) {
  test.describe(`at ${viewport.width} x ${viewport.height}`, () => {
    test.use({ viewport, hasTouch: viewport.width < 720 });

    test('every half-suit in the hand can be found and chosen', async ({ page }) => {
      const send = await openFakeGame(page);
      const hand = page.getByTestId('card-hand');
      const groups = hand.locator('.hand-half-suit');
      const more = page.getByTestId('hand-more');
      for (let count = 1; count <= EIGHT_GROUPS.length; count++) {
        send({ type: 'hand_update', hand: EIGHT_GROUPS.slice(0, count) });
        await expect(groups).toHaveCount(count);
        for (let index = 0; index < count; index++) {
          const _isWhole = () => groups.nth(index).evaluate(group => {
            const edge = group.closest('[data-testid="card-hand"]')!.getBoundingClientRect();
            const box = group.getBoundingClientRect();
            return box.left >= edge.left - 12 && box.right <= edge.right + 12;
          });
          for (let taps = 0; taps < count && !await _isWhole(); taps++) {
            await expect(more).toHaveAccessibleName(/Show \d more half-suits?/);
            await more.click();
            await hand.evaluate(element => new Promise<void>(resolve => {
              const done = setTimeout(resolve, 1_000);
              element.addEventListener('scrollend', () => { clearTimeout(done); resolve(); }, { once: true });
            }));
          }
          expect(await _isWhole(), `group ${index + 1} of ${count}`).toBe(true);
          await groups.nth(index).getByRole('button').click({ trial: true });
        }
      }
      await page.getByRole('button', { name: 'Low Hearts', exact: true }).focus();
      for (let tab = 1; tab < EIGHT_GROUPS.length; tab++) await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'High Spades', exact: true })).toBeFocused();
      await expect(page.getByRole('button', { name: 'High Spades', exact: true })).toBeInViewport();
    });

    test('Ask and Declare take a 44 px tap', async ({ page }) => {
      await openFakeGame(page);
      const declare = page.getByTestId('toggle-declare');
      const box = (await declare.boundingBox())!;
      const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      for (const offset of [-21, 21]) {
        const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.dataset.testid,
          { x: middle.x, y: middle.y + offset });
        expect(hit).toBe('toggle-declare');
      }
      await expect(page.locator('meta[name="viewport"]')).not.toHaveAttribute('content', /maximum-scale/);
    });

    test('declaring leaves open places empty and the turn label off the face', async ({ page }) => {
      await openFakeGame(page);
      await page.getByTestId('toggle-declare').click();
      await page.getByRole('button', { name: 'Low Spades', exact: true }).click();
      const owners = page.getByTestId('inline-declare-tray').locator('.declare-owner');
      await expect(owners).toHaveText(['You', ...Array(5).fill('Unassigned')]);
      await expect(owners.nth(1).locator('.sr-only')).toHaveCount(1);
      const clear = await page.locator('.declare-seat[data-self]').evaluate(wrapper => {
        const seat = wrapper.querySelector('[data-active-turn]')!;
        const label = getComputedStyle(seat, '::after');
        const tile = seat.getBoundingClientRect();
        const face = seat.querySelector('.speech-avatar')!.getBoundingClientRect();
        const chips = wrapper.querySelector('.declare-chip')!.getBoundingClientRect();
        const scale = tile.height / (seat as HTMLElement).offsetHeight;
        const height = parseFloat(label.lineHeight) * scale;
        const top = tile.top + parseFloat(label.top) * scale + new DOMMatrix(label.transform).f * scale;
        const name = seat.querySelector('[data-testid="player-display-name"]')!.getBoundingClientRect();
        return { face: top >= face.bottom, name: top >= name.bottom - 1, chips: top + height <= chips.top + 1 };
      });
      expect(clear).toEqual({ face: true, name: true, chips: true });
      await expectSeatsToFit(page, 6);
    });

    test('hints open above the hand and the language menu does not make an iPhone zoom', async ({ page }) => {
      await openFakeGame(page);
      await page.getByTestId('game-menu-toggle').click();
      const languages = page.getByRole('combobox', { name: 'Language' });
      // iPhones zoom the page when a field under 16 px takes focus.
      expect(await languages.evaluate(menu => parseFloat(getComputedStyle(menu).fontSize))).toBeGreaterThanOrEqual(16);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Low Hearts', exact: true }).click();
      await page.getByRole('button', { name: 'Hints', exact: true }).click();
      const panel = (await page.getByRole('region', { name: 'Memory hints' }).boundingBox())!;
      const footer = (await page.getByTestId('player-hand-area').boundingBox())!;
      const header = (await page.locator('.player-header').boundingBox())!;
      expect(panel.y + panel.height).toBeLessThanOrEqual(footer.y + 1);
      expect(panel.y).toBeGreaterThanOrEqual(header.y + header.height);
      expect(panel.x).toBeGreaterThanOrEqual(0);
      expect(panel.x + panel.width).toBeLessThanOrEqual(viewport.width);
      await expect(page.getByRole('button', { name: 'Close hints' })).toBeInViewport();
    });

    test('eight seats stay clear while declaring in a decided game', async ({ page }) => {
      await openFakeGame(page, { playerCount: 8, state: _won(['low_h', 'low_d', 'low_c', 'high_h', 'high_c'], ['high_s']) });
      await expect(page.getByTestId('clinch-notice')).toBeVisible();
      await expectSeatsToFit(page, 8);
      await page.getByTestId('toggle-declare').click();
      await page.getByRole('button', { name: 'Low Spades', exact: true }).click();
      await expect(page.locator('.declare-seat')).toHaveCount(4);
      await expectSeatsToFit(page, 8);
      await test.info().attach('eight-declaring', { body: await page.screenshot(), contentType: 'image/png' });
    });

    for (const [language, us, them] of [
      ['en', 'Your team has won. 3 sets left to play.', 'The other team has won. 1 set left to play.'],
      ['ja', '自分のチームの勝利が決まりました。残り3組です。', '相手チームの勝利が決まりました。残り1組です。'],
      ['fr', 'Ton équipe a gagné. Il reste 3 demi-couleurs à jouer.', 'L’autre équipe a gagné. Il reste 1 demi-couleur à jouer.'],
      ['es', 'Tu equipo ya ganó. Quedan 3 medios palos por jugar.', 'El otro equipo ya ganó. Queda 1 medio palo por jugar.'],
      ['pt-BR', 'Sua equipe já venceu. Faltam 3 meios naipes.', 'A outra equipe já venceu. Falta 1 meio naipe.'],
    ]) {
      test(`says when the game is decided in ${language}`, async ({ page }) => {
        const send = await openFakeGame(page, { language, state: _won(['low_h', 'low_d', 'low_c', 'high_h', 'high_c'], []) });
        const notice = page.getByTestId('clinch-notice');
        await expect(notice).toHaveText(us);
        const score = page.getByTestId('game-score');
        const [noticeBox, scoreBox] = [(await notice.boundingBox())!, (await score.boundingBox())!];
        expect(noticeBox.x + noticeBox.width <= scoreBox.x || noticeBox.y >= scoreBox.y + scoreBox.height).toBe(true);
        await expectSeatsToFit(page, 6);

        const base = { status: 'active', currentTurnPlayerId: 'player-0', lastMove: null, winner: null };
        send({ type: 'game_state', state: { ...base, ..._won(['low_h', 'low_d'], ['low_c', 'high_h', 'high_c', 'high_s', 'high_d']) } });
        await expect(notice).toHaveText(them);
        send({ type: 'game_state', state: { ...base, ..._won(['low_h', 'low_d', 'low_c', 'high_h'], ['high_s', 'high_c', 'high_d']) } });
        await expect(notice).toHaveCount(0);
        send({ type: 'game_state', state: { ...base, ..._won(['low_h', 'low_d', 'low_c', 'high_h'], ['low_s', 'high_c', 'high_s', 'high_d']) } });
        await expect(score.getByRole('img')).toHaveText('♦');
        await expect(score).toHaveText(/4.*♦4/);
      });
    }
  });
}

for (const viewport of [{ width: 390, height: 664 }, { width: 360, height: 640 }]) {
  test.describe(`in a phone browser at ${viewport.width} x ${viewport.height}`, () => {
    test.use({ viewport, hasTouch: true });

    for (const playerCount of [6, 8] as const) {
      test(`names, card counts and won sets can be read with ${playerCount} players`, async ({ page }) => {
        await openFakeGame(page, { playerCount, state: _won(['low_h', 'low_d'], ['high_s', 'high_c']) });
        await expect(page.locator('.game-table-seat')).toHaveCount(playerCount);
        const seat = '[data-testid="game-player-seat"]';
        for (const text of [`${seat} .truncate`, `${seat} [data-testid="card-count-badge"]`, '.book-row span']) {
          const sizes = await page.locator(text).evaluateAll(nodes => nodes.filter(node => node.getClientRects().length)
            .map(node => parseFloat(getComputedStyle(node).fontSize) * node.currentCSSZoom));
          expect(sizes.length, text).toBeGreaterThan(0);
          expect(Math.min(...sizes), text).toBeGreaterThanOrEqual(10.99);
        }
      });
    }
  });
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`a won set reaches the winner inside the usual result time with motion ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const before = _won(['low_h'], ['low_c']);
    await openFakeGame(page, {
      state: before,
      afterDeclare: () => [{ type: 'game_state', state: {
        ..._won(['low_h'], ['low_c', 'low_s']), status: 'active', currentTurnPlayerId: 'player-1', lastMove: null, winner: null,
      } }],
    });
    await _declareLowSpades(page);
    const result = page.getByRole('region', { name: 'Declared cards by actual holder' });
    await expect(result).toBeVisible();
    const shown = Date.now();
    const slot = page.getByTestId('table-books-team2').getByTestId('table-book-low_s');
    const cards = page.locator('.won-set-card');
    if (reducedMotion === 'reduce') {
      await expect(slot).toHaveCSS('opacity', '1');
      await page.waitForTimeout(5_800);
      await expect(result).toBeVisible();
      await expect(cards).toHaveCount(0);
    } else {
      await expect(slot).toHaveCSS('opacity', '0');
      await expect(cards).toHaveCount(6, { timeout: 6_000 });
      expect(Date.now() - shown).toBeGreaterThan(4_500);
      await expect(slot).toHaveCSS('opacity', '1');
    }
    await expect(page.getByTestId('won-set-gather')).toHaveCount(0);
    expect(Date.now() - shown).toBeLessThan(7_600);
    await expect(slot).toHaveCSS('opacity', '1');
  });
}

test('a second claim shows its own result while the first is still leaving', async ({ page }) => {
  const send = await openFakeGame(page);
  const _claim = (halfSuitId: string) => send({
    type: 'declaration_result', declarerId: 'player-1', halfSuitId, correct: true, winningTeam: 2,
    newTurnPlayerId: 'player-1', lastMove: 'Ziggy declared',
    assignment: Object.fromEntries([1, 2, 3, 4, 5, 6].map(rank => [`${rank}_${halfSuitId.at(-1)}`, 'player-1'])),
  });
  const result = page.locator('.declaration-reveal');
  _claim('low_h');
  await expect(result).toContainText('Low Hearts');
  await expect(result).toHaveCSS('opacity', '0', { timeout: 6_500 });
  _claim('low_c');
  await expect(result).toContainText('Low Clubs');
  await expect(result).toHaveCSS('opacity', '1');
});

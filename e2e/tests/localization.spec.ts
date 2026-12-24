import { expect, test, type WebSocketRoute, type Page } from '@playwright/test';
import ja from '../../frontend/src/locales/ja.json';
import fr from '../../frontend/src/locales/fr.json';
import es from '../../frontend/src/locales/es.json';
import ptBR from '../../frontend/src/locales/pt-BR.json';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

test('English entry points hydrate without translation keys or render errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /hydration|did not match|server rendered|React error/i.test(message.text())) errors.push(message.text());
  });
  const response = await page.goto('/');
  expect(await response!.text()).toContain('Play now!');
  await expect(page.getByRole('button', { name: 'Play now!' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Join by code' })).toBeVisible();
  await page.goto('/stats');
  await expect(page.getByRole('heading', { name: 'Sign in to see your stats' })).toBeVisible();
  await page.goto('/offline.html');
  await expect(page.getByRole('heading', { name: "You're Offline" })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try Again' })).toBeVisible();
  await page.goto('/missing-localization-page');
  await expect(page).toHaveTitle('404: This page could not be found.');
  await expect(page.getByRole('heading', { name: 'This page could not be found' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Report a problem' }))
    .toHaveAttribute('href', new RegExp(encodeURIComponent('/missing-localization-page')));
  await page.getByRole('button', { name: 'Back to Home' }).click();
  await expect(page.getByRole('button', { name: 'Play now!' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the profile language choice carries through the tutorial, offline page and manifest', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /hydration|did not match|server rendered|React error/i.test(message.text())) errors.push(message.text());
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  const language = page.getByRole('combobox', { name: 'Language', exact: true });
  await expect(language).toHaveValue('en');
  await language.selectOption({ label: '日本語' });
  await expect(page.getByRole('button', { name: '今すぐ遊ぶ！' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'コードで参加' })).toBeVisible();
  await expect.soft(page).toHaveTitle(/リテラチャー/);
  const manifests = page.locator('link[rel="manifest"]');
  await expect.soft(manifests).toHaveCount(1);
  const manifestLink = manifests.first();
  await expect.soft(manifestLink).toHaveAttribute('href', '/manifest.ja.json');
  const manifest = await page.request.get((await manifestLink.getAttribute('href'))!);
  expect(manifest.ok()).toBe(true);
  const japaneseManifest = await manifest.json();
  expect.soft(japaneseManifest).toMatchObject({
    lang: 'ja',
    name: 'Literati | カードゲーム「リテラチャー」',
    shortcuts: [expect.objectContaining({ name: '今すぐ遊ぶ' })],
  });

  await page.goto(japaneseManifest.shortcuts[0].url);
  await expect(page.locator('#play').getByRole('button', { name: '今すぐ遊ぶ！' })).toBeVisible();

  await page.goto('/tutorial');
  const intro = page.getByRole('dialog');
  await intro.getByRole('button', { name: '始めよう！' }).click();
  await expect(intro.getByRole('heading', { name: '味方を見つけよう' })).toBeVisible();
  await intro.getByRole('button', { name: 'Ana', exact: true }).click();
  await intro.getByRole('button', { name: 'わかった' }).click();
  await expect(intro.getByRole('heading', { name: 'ハーフスートとは？' })).toBeVisible();
  await intro.getByRole('button', { name: 'ダイヤのロー', exact: true }).click();
  await expect(intro.getByRole('figure', { name: 'ダイヤのロー' }).getByRole('img')).toHaveCount(6);

  await page.goto('/offline.html');
  await expect(page).toHaveTitle('オフライン | Literati');
  await expect(page.getByRole('heading', { name: 'オフラインです' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'もう一度試す' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.goto('/missing-localization-page');
  await expect.soft(page).toHaveTitle('404 ページが見つかりません');
  await expect(page.getByRole('heading', { name: /ページが見つかりません/ })).toBeVisible();

  await page.goto('/');
  await page.getByRole('button', { name: 'プロフィール', exact: true }).click();
  const saved = page.getByRole('combobox', { name: '言語', exact: true });
  await expect(saved).toHaveValue('ja');
  await saved.selectOption({ label: 'English' });
  await expect(page.getByRole('button', { name: 'Play now!' })).toBeVisible();
  await expect(manifestLink).toHaveAttribute('href', '/manifest.json');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('textbox', { name: 'Join by code' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('localized preview summaries preserve readable footer contrast', async ({ page }) => {
  await page.goto('/avatar-preview');
  await page.getByRole('button', { name: 'Successful ask', exact: true }).click();
  const status = page.locator('footer [role="status"]');
  await expect(status).toContainText('Maya asked Ana for 2♦ — got it', { timeout: 15_000 });
  await expect(status.getByText('Maya', { exact: true })).toHaveCSS('color', 'rgb(207, 223, 213)');
  await expect(status.getByText('2♦', { exact: true })).toHaveCSS('color', 'rgb(207, 223, 213)');
  await expect(status.locator('[data-ask-result]')).toHaveCSS('display', 'none');
});

test('Japanese declarations describe keyboard assignment and announce the drop target', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('literati_language', 'ja'));
  await page.goto('/tutorial');
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  for (const name of ['始めよう！', 'Ana', 'わかった', 'わかった！', '対局で要求してみる']) {
    await button(name).click();
  }
  for (const [card, player] of [['6♦', 'Maya'], ['2♦', 'Lin']]) {
    await button('ダイヤのロー').click();
    await button(card + 'を選択').click();
    await dialog.getByRole('button', { name: new RegExp(player + '.*要求する相手') }).click();
  }
  await expect(dialog.getByText(/味方にダイヤのローが6枚そろいました/)).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('radio', { name: '宣言', exact: true }).click();
  await button('ダイヤのロー').click();

  const card = button('2♦。味方にドラッグしてください');
  await expect(card).toHaveAccessibleDescription(ja.declarations.inlineInstructions);
  await card.press('Space');
  await button('選んだカードをAnaに割り当てる').press('Enter');
  await button('Anaから2♦の割り当てを外すか、別の味方にドラッグしてください').press('Space');
  await expect(card).toBeVisible();

  const seat = dialog.getByRole('img', { name: 'Anaのアバター' });
  const start = (await card.boundingBox())!;
  const end = (await seat.boundingBox())!;
  const x = start.x + start.width / 2;
  const y = start.y + start.height / 2;
  const announcement = dialog.locator('[aria-live="assertive"]');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y);
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });
  await expect(announcement).toHaveText('2♦はAnaの上にあります。');
  await page.mouse.up();
  await expect(announcement).toHaveText('2♦をAnaにドロップしました。');
  await expect(button('Anaから2♦の割り当てを外すか、別の味方にドラッグしてください')).toBeVisible();
});

const additionalLanguages = [
  { locale: 'fr', label: 'Français', catalog: fr, guestName: 'Élodie' },
  { locale: 'es', label: 'Español', catalog: es, guestName: 'José' },
  { locale: 'pt-BR', label: 'Português (Brasil)', catalog: ptBR, guestName: 'João' },
];

async function _expectLanguageMenuFits(page: Page) {
  const select = page.getByRole('combobox');
  await expect(select).toBeInViewport();
  const bounds = (await select.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

for (const { locale, label, catalog, guestName } of additionalLanguages) {
  test(`${label} accepts an accented guest name and explains invalid characters`, async ({ page }) => {
    await page.addInitScript(language => localStorage.setItem('literati_language', language), locale);
    await page.goto('/');
    await page.getByRole('button', { name: catalog.home.playNow }).click();
    const dialog = page.getByRole('dialog', { name: catalog.guest.welcomeToLiterati });
    const input = dialog.getByRole('textbox', { name: catalog.guest.displayName });
    await expect(input).toHaveAccessibleDescription(catalog.guest.lettersNumbersSpacesAndOnly);
    await input.fill('@');
    await input.press('Enter');
    await expect(input).toHaveAccessibleDescription(catalog.validation.nameCharacters);

    await input.fill(guestName);
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(input).toBeVisible();
    await input.press('Enter');
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('literati_guest_session')!).displayName)).toBe(guestName);
  });

  test(`${label} persists from the profile through tutorials and offline entry points`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/');
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    const language = page.getByRole('combobox', { name: 'Language', exact: true });
    await expect(language.getByRole('option')).toHaveCount(5);
    await language.selectOption({ label });
    await _expectLanguageMenuFits(page);
    await test.info().attach(`${locale}-profile-menu-mobile`, { body: await page.screenshot(), contentType: 'image/png' });
    await expect(page.getByRole('button', { name: catalog.home.playNow })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    expect(await page.evaluate(() => localStorage.getItem('literati_language'))).toBe(locale);

    await page.reload();
    await expect(page.getByRole('textbox', { name: catalog.home.joinByCode, exact: true })).toBeVisible();
    await expect(page).toHaveTitle(catalog.home.pageTitle);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', `/manifest.${locale}.json`);
    const manifest = await (await page.request.get(`/manifest.${locale}.json`)).json();
    expect(manifest).toMatchObject({
      lang: locale,
      name: catalog.app.manifestName,
      shortcuts: [expect.objectContaining({ name: catalog.app.playNow })],
    });

    await page.goto('/tutorial');
    await expect(page).toHaveTitle(catalog.app.title);
    const tutorial = page.getByRole('dialog');
    await tutorial.getByRole('button', { name: catalog.tutorial.letsGo, exact: true }).click();
    await expect(tutorial.getByRole('heading', { name: catalog.tutorial.teamTitle, exact: true })).toBeVisible();
    await tutorial.getByRole('button', { name: 'Ana', exact: true }).click();
    await tutorial.getByRole('button', { name: catalog.tutorial.gotIt, exact: true }).click();
    await expect(tutorial.getByRole('heading', { name: catalog.tutorial.halfTitle, exact: true })).toBeVisible();
    const diamonds = catalog.cardLabels.halfSuit.replace('{{tier}}', catalog.cardLabels.low).replace('{{suit}}', catalog.cardLabels.suits.d);
    await tutorial.getByRole('button', { name: diamonds, exact: true }).click();
    await expect(tutorial.getByRole('figure', { name: diamonds, exact: true }).getByRole('img')).toHaveCount(6);

    await page.goto('/offline.html');
    await expect(page).toHaveTitle(catalog.app.offlineTitle);
    await expect(page.getByRole('heading', { name: catalog.app.offlineHeading, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: catalog.app.offlineRetry, exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await page.goto('/missing-localization-page');
    await expect(page).toHaveTitle(catalog.app.notFoundTitle);
    await expect(page.getByRole('heading', { name: catalog.app.notFound })).toBeVisible();

    await page.goto('/');
    await page.getByRole('button', { name: catalog.home.profile, exact: true }).click();
    const saved = page.getByRole('combobox');
    await expect(saved).toHaveValue(locale);
    await saved.selectOption({ label: '日本語' });
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
    await expect(page.getByRole('button', { name: '今すぐ遊ぶ！' })).toBeVisible();
    await saved.selectOption('en');
    await expect(page.getByRole('button', { name: 'Play now!' })).toBeVisible();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(errors).toEqual([]);
  });

  test(`${label} updates the game menu without changing the player and survives reconnects`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sockets: WebSocketRoute[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('literati_guest_session', JSON.stringify({
        type: 'guest', displayName: 'Language Player', sessionId: 'language-recovery', createdAt: Date.now(),
      }));
      localStorage.setItem('literati_backend_token', JSON.stringify({
        token: 'language-token', displayName: 'Language Player', recoveryKey: 'language-recovery', expiresAt: Date.now() + 86_400_000,
      }));
    });
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      const body = pathname === '/api/rooms/LANG01' ? {
        room: {
          id: 'language-room', code: 'LANG01', invite_code: '0123456789abcdef', host_user_id: null,
          player_count: 6, card_removal_variant: 'remove_7s', status: 'in_progress',
          created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        },
      } : pathname === '/api/auth/me' ? {
        isGuest: true, sessionId: 'player-0', displayName: 'Language Player', avatarId: 'avatar-1',
      } : {};
      await route.fulfill({ json: body });
    });
    await page.routeWebSocket(/\/ws\/game\//, socket => {
      sockets.push(socket);
      socket.onMessage(message => {
        if (JSON.parse(String(message)).type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
      });
      socket.send(JSON.stringify({
        type: 'game_init', myPlayerId: 'player-0', myHand: ['1_s', '3_h', '5_d', '6_c', '9_s'],
        players: ['Language Player', 'Maya', 'Raj', 'Lin', 'Ana', 'Omar'].map((displayName, seatIndex) => ({
          playerId: `player-${seatIndex}`, displayName, avatarId: `avatar-${seatIndex + 1}`,
          teamId: seatIndex % 2 + 1, seatIndex, cardCount: 5, isBot: false, isGuest: true, isCurrentTurn: seatIndex === 0,
        })),
        gameState: {
          status: 'active', currentTurnPlayerId: 'player-0', scores: { team1: 0, team2: 0 },
          lastMove: null, winner: null, tiebreakerWinner: null, declaredSuits: [],
        },
        variant: 'remove_7s', playerCount: 6,
      }));
    });
    await page.goto('/game/LANG01');
    await expect(page.getByTestId('card-hand')).toBeVisible();
    await expect(page.getByTestId('deal-animation')).toHaveCount(0, { timeout: 15_000 });
    const session = await page.evaluate(() => localStorage.getItem('literati_guest_session'));
    await page.getByTestId('game-menu-toggle').click();
    const select = page.getByRole('combobox');
    await expect(select).toHaveAccessibleName('Language');
    await select.selectOption({ label });
    await expect(select).toHaveValue(locale);
    await _expectLanguageMenuFits(page);
    await test.info().attach(`${locale}-game-menu-mobile`, { body: await page.screenshot(), contentType: 'image/png' });
    await expect(page.getByTestId('game-menu-toggle')).toHaveAccessibleName(catalog.game.labels.gameMenu);
    await expect(page.getByRole('slider', { name: catalog.game.GameHeader.botSpeed, exact: true })).toBeVisible();
    await page.getByTestId('game-menu-toggle').click();
    await expect(page.getByRole('radio', { name: catalog.game.actions.ask, exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    expect(sockets).toHaveLength(1);
    expect(await page.evaluate(() => localStorage.getItem('literati_guest_session'))).toBe(session);

    await sockets[0].close({ code: 3001, reason: 'language reconnect check' });
    await expect.poll(() => sockets.length).toBe(2);
    await expect(page.getByTestId('game-menu-toggle')).toHaveAccessibleName(catalog.game.labels.gameMenu);
    await page.getByTestId('game-menu-toggle').click();
    await expect(page.getByRole('combobox')).toHaveValue(locale);
    await page.reload();
    await expect(page.getByTestId('card-hand')).toBeVisible();
    await expect(page.getByTestId('game-menu-toggle')).toHaveAccessibleName(catalog.game.labels.gameMenu);
    await page.getByTestId('game-menu-toggle').click();
    await expect(page.getByRole('combobox')).toHaveValue(locale);
    await page.getByRole('combobox').selectOption({ label: '日本語' });
    await expect(page.getByTestId('game-menu-toggle')).toHaveAccessibleName('ゲームメニュー');
    await page.getByRole('combobox').selectOption('en');
    await expect(page.getByTestId('game-menu-toggle')).toHaveAccessibleName('Game menu');
    expect(errors).toEqual([]);
  });
}

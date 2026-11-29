import { expect, test } from '@playwright/test';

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
  await expect(page.getByRole('heading', { name: 'This page could not be found.' })).toBeVisible();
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
  await expect(card).toHaveAccessibleDescription(/Enterキーかスペースキーで未割り当てのカードを選びます。/);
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

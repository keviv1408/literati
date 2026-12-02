import { expect, test, type Page } from '@playwright/test';
import { supabaseUrl } from '../../frontend/src/lib/supabase/config';
import en from '../../frontend/src/locales/en.json';
import es from '../../frontend/src/locales/es.json';
import ja from '../../frontend/src/locales/ja.json';

test.use({ serviceWorkers: 'block' });

async function _trackVisibleLabels(page: Page) {
  await page.addInitScript(() => {
    const labels = new Set<string>();
    Object.assign(window, { visibleJoinLabels: labels });
    function record() {
      const label = document.querySelector<HTMLLabelElement>('label[for="room-join-input"]');
      if (label?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        labels.add(label.textContent!.trim());
      }
      requestAnimationFrame(record);
    }
    requestAnimationFrame(record);
  });
}

async function _expectOnlyLabel(page: Page, expected: string) {
  await expect(page.getByRole('textbox', { name: expected })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Array.from(
    (window as Window & { visibleJoinLabels: Set<string> }).visibleJoinLabels,
  ))).toEqual([expected]);
}

test('a guest refresh paints only the selected language while scripts load late', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  await page.getByRole('combobox', { name: 'Language', exact: true }).selectOption('es');
  await expect(page.getByLabel(es.home.joinByCode)).toBeVisible();

  await _trackVisibleLabels(page);
  const scripts = Promise.withResolvers<void>();
  await page.route('**/_next/static/**/*.js', async route => {
    await scripts.promise;
    await route.continue();
  });
  try {
    await page.reload({ waitUntil: 'commit' });
    await page.locator('label[for="room-join-input"]').waitFor({ state: 'attached' });
    await expect(page.getByRole('textbox', { name: en.home.joinByCode })).toBeHidden();
  } finally {
    scripts.resolve();
  }
  await _expectOnlyLabel(page, es.home.joinByCode);
});

async function _setUpAccount(page: Page, origin: string, device: string, profile: string | null, profileReady?: Promise<void>) {
  const session = {
    access_token: 'test-access-token', refresh_token: 'test-refresh-token',
    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'test-player', user_metadata: {} },
  };
  await page.context().addCookies([{
    name: `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token.0`,
    value: `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`, url: origin,
  }]);
  await page.addInitScript(language => localStorage.setItem('literati_language', language), device);
  await page.route(`${supabaseUrl}/**`, async route => {
    if (new URL(route.request().url()).pathname !== '/rest/v1/user_profiles') return route.fulfill({ json: {} });
    await profileReady;
    if (profile === 'unavailable') return route.fulfill({ status: 503, body: '' });
    await route.fulfill({ json: { display_name: 'Player', nickname_suggestion: null, avatar_id: null, default_language: profile } });
  });
}

const accountCases = [
  { device: 'es', profile: 'en', expected: en.home.joinByCode },
  { device: 'en', profile: 'ja', expected: ja.home.joinByCode },
  { device: 'es', profile: null, expected: es.home.joinByCode },
];

for (const { device, profile, expected } of accountCases) {
  test(`refresh with ${device} on the device and ${profile ?? 'no language'} on the account`, async ({ page, baseURL }) => {
    await _trackVisibleLabels(page);
    const response = Promise.withResolvers<void>();
    await _setUpAccount(page, baseURL!, device, profile, response.promise);
    const requested = page.waitForRequest('**/rest/v1/user_profiles?**');
    try {
      await page.goto('/');
      await requested;
      await expect(page.locator('#room-join-input')).toBeHidden();
    } finally {
      response.resolve();
    }
    await _expectOnlyLabel(page, expected);
    expect(await page.evaluate(() => localStorage.getItem('literati_language'))).toBe(device);
  });
}

test('a failed nickname lookup offers retry in the device language before play', async ({ page, baseURL }) => {
  await _setUpAccount(page, baseURL!, 'es', 'unavailable');
  await page.goto('/');
  await expect(page.getByRole('button', { name: es.account.retrySettings })).toBeVisible();
  await expect(page.getByText(es.account.nicknameUnavailable)).toBeVisible();
});

test('a first-time guest can read the English page without JavaScript', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
  try {
    await page.goto('/');
    await expect(page.getByRole('textbox', { name: en.home.joinByCode })).toBeVisible();
  } finally {
    await page.close();
  }
});

test('a failed app script leaves the static homepage readable', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('literati_language', 'ja'));
  await page.route('**/_next/static/**/*.js', route => route.abort());
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: en.home.joinByCode })).toBeVisible();
});

for (const { device, profile, catalog } of [
  { device: 'es', profile: 'en', catalog: en },
  { device: 'en', profile: 'ja', catalog: ja },
  { device: 'es', profile: null, catalog: es },
]) {
  test(`the crash screen uses the table language with ${device} on the device and ${profile ?? 'no language'} on the account`, async ({ page, baseURL }) => {
    await _setUpAccount(page, baseURL!, device, profile);
    await page.goto('/avatar-preview?avatar=avatar-13');
    const ask = page.getByRole('button', { name: catalog.preview.success });
    await expect(ask).toBeVisible();
    await page.evaluate(() => {
      // The speech bubble creates an observer in its layout effect on the first ask.
      window.ResizeObserver = class extends ResizeObserver {
        observe() { throw new Error('Test speech bubble failure'); }
      };
    });
    await ask.click();
    await expect(page.getByText(catalog.app.applicationError, { exact: false })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', profile ?? device);
    expect(await page.evaluate(() => localStorage.getItem('literati_language'))).toBe(device);
  });
}

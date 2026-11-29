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

test('localized preview summaries preserve readable footer contrast', async ({ page }) => {
  await page.goto('/avatar-preview');
  await page.getByRole('button', { name: 'Successful ask', exact: true }).click();
  const status = page.locator('footer [role="status"]');
  await expect(status).toContainText('Maya asked Ana for 2♦ — got it', { timeout: 15_000 });
  await expect(status.getByText('Maya', { exact: true })).toHaveCSS('color', 'rgb(207, 223, 213)');
  await expect(status.getByText('2♦', { exact: true })).toHaveCSS('color', 'rgb(207, 223, 213)');
  await expect(status.locator('[data-ask-result]')).toHaveCSS('display', 'none');
});

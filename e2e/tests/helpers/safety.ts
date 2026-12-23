import type { BrowserContext } from '@playwright/test';

/** Saves an adult's answer in this browser, so a test does not have to go through the age and rules screen. */
export async function seedAnswer(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (localStorage.getItem('literati_safety')) return;
    localStorage.setItem('literati_safety', JSON.stringify({ ageGroup: 'adult', rulesVersion: 1, answeredAt: Date.now() }));
  });
}

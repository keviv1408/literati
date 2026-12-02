import { expect, test } from '@playwright/test';
import en from '../../frontend/src/locales/en.json';

test.use({ javaScriptEnabled: false, userAgent: 'Twitterbot/1.0' });

test('home and invite cards share the image on the configured sitemap origin', async ({ page, request }) => {
  const robots = await request.get('/robots.txt');
  expect(robots.ok()).toBe(true);
  const sitemap = (await robots.text()).match(/^Sitemap: (.+)$/m)?.[1];
  expect(sitemap).toBeTruthy();
  const image = new URL('/opengraph-image', sitemap).href;

  for (const path of ['/', '/room/PRIV42?host=PrivateName']) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    const head = page.locator('head');
    await expect(head.locator('title')).toHaveCount(1);
    await expect(head.locator('meta[property="og:image"]')).toHaveAttribute('content', image);
    await expect(head.locator('meta[name="twitter:image"]')).toHaveAttribute('content', image);
    await expect(head.locator('meta[name="twitter:card"]')).toHaveAttribute('content', 'summary_large_image');
    const title = path === '/' ? en.app.title : "You're invited to a Literati table";
    await expect(head.locator('meta[property="og:title"]')).toHaveAttribute('content', title);
    await expect(head.locator('meta[name="twitter:title"]')).toHaveAttribute('content', title);
    if (path !== '/') {
      await expect(head.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');
      const preview = await head.locator('meta[property^="og:"], meta[name^="twitter:"]').evaluateAll(
        tags => tags.map(tag => tag.getAttribute('content')).join(' '),
      );
      expect(preview).not.toMatch(/PRIV42|PrivateName/);
    }
  }
});

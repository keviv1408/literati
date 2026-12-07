import { expect, test } from '@playwright/test';
import { Box3, Vector2, Vector3 } from '../../frontend/node_modules/three';
import { Model } from '../../frontend/src/components/creatures/geometry';
import {
  createSirStretchalot,
  stretchalotMotion,
} from '../../frontend/src/components/creatures/sirStretchalot';

test('both takes hold one card corner and keep their hooves planted on phone seat layouts', () => {
  for (const [x, y, fromX, fromY] of [
    [333, 389, 56, 181],
    [56, 171, 333, 397],
    [195, 64, 56, 181],
    [56, 389, 195, 500],
    [333, 171, 195, 73],
  ]) {
    const model = new Model();
    createSirStretchalot(model)(0, 0);
    const root = model.root;
    const lips = root.getObjectByName('card-grip')!;
    const hooves = root.getObjectByName('planted-hooves')!;
    const card = { offsetWidth: 48, offsetHeight: 72, style: {} } as HTMLElement;
    const source = new Vector2(fromX, -fromY);
    const home = new Vector2(x, -y);
    const corrections: number[] = [];
    for (let take = 0; take < 2; take++) {
      const frame = stretchalotMotion(root, home, source, 35, card, 390, 578);
      frame(0);
      root.updateMatrixWorld();
      const planted = hooves.matrixWorld.clone();
      let corner: Vector2 | undefined;
      for (let tick = 81; tick <= 200; tick++) {
        frame(tick / 200);
        const grip = lips.getWorldPosition(new Vector3());
        const transform = card.style.transform.match(
          /translate3d\(([^p]+)px,([^p]+)px,0\) rotate\(([^r]+)rad\) scale\(([^)]+)\)/,
        )!;
        const [dx, dy, roll, scale] = transform.slice(1).map(Number);
        const center = source.clone().add(new Vector2(dx, -dy));
        if (!corner) {
          expect(Math.hypot(dx, dy)).toBeLessThan(0.001);
          corner = new Vector2(grip.x - center.x, grip.y - center.y);
          expect(Math.abs(corner.x)).toBeCloseTo(22);
          expect(Math.abs(corner.y)).toBeCloseTo(34);
        }
        const held = corner.clone().rotateAround(new Vector2(), -roll).multiplyScalar(scale).add(center);
        expect(Math.hypot(grip.x - held.x, grip.y - held.y)).toBeLessThan(0.01);
        expect(hooves.matrixWorld.elements).toEqual(planted.elements);
        const head = new Box3().setFromObject(lips.parent!, true);
        expect(Math.min(head.min.x, 390 - head.max.x, -head.max.y, 578 + head.min.y)).toBeGreaterThanOrEqual(
          0,
        );
        if (tick === 168) corrections.push(roll);
      }
    }
    expect(Math.abs(corrections[1] - corrections[0])).toBeGreaterThan(0.25);
    model.dispose();
  }
});

test.use({ viewport: { width: 390, height: 844 }, isMobile: true });
for (const fallback of ['reduced motion', 'no WebGL'] as const) {
  test('presents the viewer card and accepts another move with ' + fallback, async ({ page }) => {
    if (fallback === 'reduced motion') await page.emulateMedia({ reducedMotion: 'reduce' });
    else
      await page.addInitScript(() => {
        Object.defineProperty(window, 'WebGL2RenderingContext', { value: undefined });
      });
    await page.goto('/avatar-preview?avatar=avatar-16');
    await page.getByRole('button', { name: 'Successful ask' }).click();
    const flight = page.getByTestId('card-flight-card');
    await expect(flight.locator('.card-flight-face')).toHaveAttribute('aria-label', /2.*diamonds/i, {
      timeout: 12000,
    });
    await expect(flight).not.toHaveAttribute('data-retrieving', /.+/);
    await expect(page.locator('.creature-retrieval')).toBeHidden();
    const denial = page.getByRole('button', { name: 'Denied ask' });
    await expect(denial).toBeEnabled();
    await denial.click();
    await expect(page.getByTestId('ask-denied-x')).toBeVisible({ timeout: 12000 });
    await expect(denial).toBeEnabled({ timeout: 12000 });
  });
}

test('accepts a denial during the first close-up grab and retires the held card', async ({ page }) => {
  await page.goto('/avatar-preview/sir-stretchalot');
  await page.getByRole('button', { name: 'Grab a card' }).click();
  await expect(page.getByTestId('card-flight-card')).toHaveAttribute('data-retrieving', 'sir-stretchalot');
  await page.getByRole('button', { name: 'Denial', exact: true }).click();
  await expect(page.locator('[data-gesture=denied]')).toBeVisible();
  await expect(page.getByTestId('card-flight-card')).toHaveCount(0);
  await expect(page.locator('[data-retrieving]')).toHaveCount(0);
});

test('restores Japanese before the unlock entrance chooses its voice', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('literati_language', 'ja'));
  const clips: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/sounds/table/')) clips.push(request.url());
  });
  await page.goto('/avatar-preview/sir-stretchalot?take=unlock');
  await expect(page.locator('[data-gesture=unlock]')).toBeVisible();
  await expect(page.locator('q')).toContainText('わしの隣');
  await expect(page.getByTestId('card-flight-card')).toBeAttached({ timeout: 10000 });
  expect(clips).toEqual([]);
});

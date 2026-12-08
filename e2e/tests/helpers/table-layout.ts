import { expect, type Page } from '@playwright/test';

export async function expectSeatsToFit(page: Page, count: number) {
  const seats = page.locator('.game-table-seat');
  await expect(seats).toHaveCount(count);
  await expect.poll(() => seats.evaluateAll(slots => {
    const bounds = slots[0].closest('.game-table-space')!.getBoundingClientRect();
    const occupied = slots.flatMap((slot, index) =>
      Array.from(slot.querySelectorAll('[data-testid="game-player-seat"], .speech-avatar, [role="group"]'),
        element => ({ index, box: element.getBoundingClientRect() })),
    );
    return occupied.every(({ index, box }) =>
      box.left >= bounds.left && box.right <= bounds.right && box.top >= bounds.top && box.bottom <= bounds.bottom &&
      occupied.every(other => other.index === index || box.right <= other.box.left || other.box.right <= box.left ||
        box.bottom <= other.box.top || other.box.bottom <= box.top),
    );
  })).toBe(true);
}

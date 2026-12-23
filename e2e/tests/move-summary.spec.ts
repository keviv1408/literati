import { expect, test, type Page } from '@playwright/test';
import { cardLabel, halfSuitLabel } from '../../frontend/src/types/game';
import { Model } from '../soak/lib/model';
import { halfSuits, legalHits } from '../soak/lib/policy';
import { cut, findFrame, routeGameSocket, type Wire } from './helpers/gameWire';
import { seedAnswer } from './helpers/safety';

function _socket(wire: Wire) { return wire.sockets.at(-1)!; }

async function _ready(page: Page, wire: Wire) {
  await expect.poll(() => Boolean(wire.sockets.at(-1) && findFrame(_socket(wire), 'game_init')), { timeout: 30_000 }).toBe(true);
  await expect(page.getByTestId('card-hand')).toBeVisible();
  await expect(page.getByTestId('deal-animation')).toHaveCount(0, { timeout: 15_000 });
  return findFrame(_socket(wire), 'game_init')!.msg;
}

async function _reconnect(page: Page, wire: Wire) {
  const before = wire.sockets.length;
  await cut(_socket(wire), 'both');
  await expect.poll(() => wire.sockets.length).toBeGreaterThan(before);
  return _ready(page, wire);
}

test('English and Japanese clients keep the same move facts across language changes and reconnects', async ({ browser }) => {
  test.setTimeout(180_000);
  const contexts = await Promise.all(Array.from({ length: 6 }, () => browser.newContext()));
  await Promise.all(contexts.map(seedAnswer));
  try {
    const pages = await Promise.all(contexts.map(context => context.newPage()));
    const wires = await Promise.all(pages.map(routeGameSocket));
    const host = pages[0];
    await host.goto('/');
    await host.getByRole('button', { name: /Play now!/ }).click();
    await host.getByPlaceholder('e.g. CardShark99').fill('Move Host');
    await host.getByRole('button', { name: 'Continue as Guest' }).click();
    await host.getByRole('button', { name: 'Create Room', exact: true }).click();
    await expect(host.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
    const roomUrl = host.url();
    for (let i = 1; i < 6; i++) {
      await pages[i].goto(roomUrl);
      await pages[i].getByTestId('join-name-input').fill(`Move Player ${i}`);
      await pages[i].getByTestId('join-room-btn').click();
      await expect(pages[i].getByTestId('lobby-player-count')).toHaveText(new RegExp(`^${i + 1}/6`));
    }
    await host.getByTestId('start-game-btn').click();
    const inits = await Promise.all(pages.map((page, i) => _ready(page, wires[i])));
    const model = Model.fromInits(inits);
    const actorIndex = inits.findIndex(init => init.myPlayerId === model.turn);
    const actor = pages[actorIndex];
    const actorWire = wires[actorIndex];
    const otherIndex = (actorIndex + 1) % 6;
    const japanese = pages[otherIndex];
    const japaneseWire = wires[otherIndex];
    const japaneseBanner = japanese.getByTestId('last-move-display');
    const hits = legalHits(model, model.turn);
    const first = hits.find(hit => hits.filter(other =>
      other.targetPlayerId === hit.targetPlayerId &&
      [...halfSuits().values()].some(cards => cards.includes(hit.cardId) && cards.includes(other.cardId)),
    ).length >= 2) ?? hits[0];
    const [suitId, suitCards] = [...halfSuits()].find(([, cards]) => cards.includes(first.cardId))!;
    const requested = hits.filter(hit => hit.targetPlayerId === first.targetPlayerId && suitCards.includes(hit.cardId)).slice(0, 2);
    test.info().annotations.push({ type: 'asked cards', description: requested.map(hit => hit.cardId).join(', ') });
    await actor.getByRole('button', { name: halfSuitLabel(suitId), exact: true }).click();
    for (const hit of requested) await actor.getByTestId(`inline-ask-card-${hit.cardId}`).click();
    await actor.locator(`[data-testid="game-player-seat"][data-player-id="${first.targetPlayerId}"]`).click();
    for (const hit of requested) {
      await expect.poll(() => Boolean(findFrame(_socket(actorWire), 'ask_result', msg => msg.cardId === hit.cardId))).toBe(true);
      model.applyAsk(model.turn, hit.targetPlayerId, hit.cardId, true);
    }
    const banner = actor.getByTestId('last-move-display');
    await expect(banner).toContainText(requested.length > 1 ? 'got them' : 'got it', { timeout: 15_000 });
    await expect(banner.locator('[data-ask-result="received"]')).toHaveAttribute('aria-hidden', 'true');
    await expect(banner).toHaveAttribute('aria-live', 'polite');
    await test.info().attach('ask-banner', { body: await banner.screenshot(), contentType: 'image/png' });
    const englishAsk = await banner.innerText();
    await expect(japaneseBanner).toHaveText(englishAsk);
    const gameUrl = japanese.url();
    const socketCount = japaneseWire.sockets.length;
    const guestSession = await japanese.evaluate(() => localStorage.getItem('literati_guest_session'));
    expect(guestSession).toBeTruthy();
    await japanese.getByTestId('game-menu-toggle').click();
    await japanese.getByRole('combobox', { name: 'Language', exact: true }).selectOption({ label: '日本語' });
    await expect(japanese.getByTestId('game-menu-toggle')).toHaveAccessibleName('ゲームメニュー');
    await japanese.getByTestId('game-menu-toggle').click();
    await expect(japaneseBanner).toContainText('を要求');
    await expect(japaneseBanner).toContainText(requested.length > 1 ? 'すべて獲得！' : '獲得！');
    for (const hit of requested) await expect(japaneseBanner).toContainText(cardLabel(hit.cardId));
    await expect(japanese).toHaveURL(gameUrl);
    expect(await japanese.evaluate(() => localStorage.getItem('literati_guest_session'))).toBe(guestSession);
    expect(japaneseWire.sockets).toHaveLength(socketCount);
    expect(_socket(japaneseWire).closed).toBeNull();
    await expect(banner).toHaveText(englishAsk);

    const finalAsk = requested.at(-1)!;
    const playerInit = await _reconnect(actor, actorWire);
    expect(playerInit.gameState.lastMoveDetails).toEqual({ type: 'ask', askerId: model.turn, targetId: first.targetPlayerId, cardId: finalAsk.cardId, success: true });
    await expect(banner).toContainText(`${cardLabel(finalAsk.cardId)} — got it`);

    const japaneseInit = await _reconnect(japanese, japaneseWire);
    expect(japaneseInit.myPlayerId).toBe(inits[otherIndex].myPlayerId);
    expect(japaneseInit.gameState.lastMoveDetails).toEqual(playerInit.gameState.lastMoveDetails);
    await expect(japaneseBanner).toContainText(cardLabel(finalAsk.cardId));
    await expect(japaneseBanner).toContainText('を要求。 獲得！');

    const [declareSuitId, declareCards] = [...halfSuits()].find(([, cards]) =>
      cards.some(card => model.hands.get(model.turn)!.has(card)) &&
      cards.some(card => !model.hands.get(model.turn)!.has(card)),
    )!;
    const assignment = Object.fromEntries(declareCards.map(card => [card, model.turn]));
    _socket(actorWire).server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: declareSuitId, assignment }));
    await expect.poll(() => findFrame(_socket(actorWire), 'error')?.msg ?? Boolean(findFrame(_socket(actorWire), 'declaration_result'))).toBe(true);
    const declaration = findFrame(_socket(actorWire), 'declaration_result')!.msg;
    expect(declaration.correct).toBe(false);
    const reveal = actor.getByRole('region', { name: 'Declared cards by actual holder' });
    await expect(reveal).toContainText(halfSuitLabel(declareSuitId));
    await expect(reveal).toContainText(`Team ${declaration.winningTeam} scores 1 point`);
    await expect(reveal.getByRole('table', { name: 'Missed cards' })).toBeVisible();
    const rejoined = await _reconnect(actor, actorWire);
    expect(rejoined.gameState.lastMoveDetails).toEqual({ type: 'declaration', declarerId: model.turn, halfSuitId: declareSuitId, correct: false, winningTeam: declaration.winningTeam, timedOut: false });
    await expect(banner).toContainText('incorrect!');
    await test.info().attach('declaration-banner-after-reconnect', { body: await banner.screenshot(), contentType: 'image/png' });
    await expect(japaneseBanner).toBeVisible({ timeout: 10_000 });
    await expect(japaneseBanner).toContainText(`不正解！チーム${declaration.winningTeam}に1点`);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

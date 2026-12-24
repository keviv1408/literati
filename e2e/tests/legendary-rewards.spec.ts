import { chromium, expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createServerClient } from '../../frontend/node_modules/@supabase/ssr';
import { createClient } from '../../backend/node_modules/@supabase/supabase-js';
import { parse } from '../../backend/node_modules/dotenv';
import { Pool } from '../../backend/node_modules/pg';
import en from '../../frontend/src/locales/en.json';
import { buildHalfSuitMap } from '../../backend/src/game/halfSuits';
import { createGameState, buildPersistedSnapshot } from '../../backend/src/game/gameState';
import { RULES_VERSION } from '../../backend/src/safety/rules';
import { findFrame, routeGameSocket, publicStateAt, type GameSocket, type Wire } from './helpers/gameWire';
import { seedAnswer } from './helpers/safety';

test.beforeEach(({ context }) => seedAnswer(context));

const origin = 'http://localhost:3011';
const api = 'http://localhost:3012/api';
const localAuth = 'http://127.0.0.1:54321';

async function _previewReward(page: Page, name: string, kind: 'Avatars' | 'Decks') {
  await page.getByRole('button', { name: kind, exact: true }).click();
  await page.getByRole('button', { name: 'Preview ' + name, exact: true }).click();
  return page.getByRole('region', { name: 'Preview ' + name, exact: true });
}

async function _expectDeckArt(container: Locator, deckId: string, mode: 'thumbnail' | 'fan') {
  const names = mode === 'thumbnail' ? ['Q of Hearts'] : ['A of Spades', '7 of Diamonds', 'Q of Hearts'];
  await expect(container.locator('[data-kind="deck"] [role="img"]')).toHaveCount(names.length);
  for (const name of names) {
    const sheet = name === '7 of Diamonds' ? 'sevens' : '48';
    const face = container.getByLabel(name, { exact: true });
    await expect(face.locator(`[style*="${deckId}-${sheet}"]`)).toBeVisible();
  }
}

async function signIn(context: BrowserContext, anonKey: string, email: string, password: string) {
  const cookies = new Map<string, string>();
  const client = createServerClient(localAuth, anonKey, {
    cookies: {
      getAll: () => Array.from(cookies, ([name, value]) => ({ name, value })),
      setAll: (rows) => rows.forEach((row) => cookies.set(row.name, row.value)),
    },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  const nickname = 'Member-' + data.user!.id.slice(0, 8);
  const saved = await client.from('user_profiles').update({ display_name: nickname })
    .eq('id', data.user!.id).not('nickname_suggestion', 'is', null);
  if (saved.error) throw saved.error;
  const agreed = await fetch(`${api}/safety/agree`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${data.session!.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ageGroup: 'adult', rulesVersion: RULES_VERSION }),
  });
  expect(agreed.ok).toBe(true);
  await context.addCookies(Array.from(cookies, ([name, value]) => ({ name, value, url: origin })));
  return data.session!.access_token;
}

async function finalHand(
  db: Pool,
  guest: string,
  member: string,
  loss: boolean,
  avatar = 'avatar-1',
  variant = 'remove_7s',
  firstIsGuest = avatar !== 'avatar-13',
  splitForAsks = false,
  secondAvatar = 'avatar-2',
) {
  const id = randomUUID(),
    generation = randomUUID(),
    code = id.slice(0, 6).toUpperCase();
  const seats = Array.from({ length: 6 }, (_, i) => ({
    playerId: i === 0 ? guest : i === 1 ? member : `bot_${Date.now()}_${i}`,
    seatIndex: i,
    teamId: (i % 2) + 1,
    displayName: ['Guest', 'Member', 'Bot One', 'Bot Two', 'Bot Three', 'Bot Four'][i],
    avatarId: i === 0 ? avatar : i === 1 ? secondAvatar : 'avatar-' + (i + 1),
    isGuest: i === 0 && firstIsGuest,
    isBot: i >= 2,
  }));
  const gs = createGameState({
    roomId: id,
    roomCode: code,
    generation,
    playerCount: 6,
    variant,
    seats,
  });
  const sets: Map<string, string[]> = buildHalfSuitMap(gs.variant);
  const cards = [...sets.get('low_s')!];
  if (splitForAsks && variant === 'remove_2s') {
    const seven = cards.indexOf('7_s');
    [cards[2], cards[seven]] = [cards[seven], cards[2]];
  }
  for (const seat of seats) gs.hands.set(seat.playerId, new Set());
  gs.hands.set(guest, new Set(cards.slice(0, 5)));
  gs.hands.set(member, new Set(cards.slice(5)));
  if (splitForAsks) {
    gs.hands.set(guest, new Set(cards.slice(0, 2)));
    gs.hands.set(member, new Set(cards.slice(2, 5)));
    gs.hands.set(seats[2].playerId, new Set(cards.slice(5)));
  }
  let index = 0;
  for (const suit of sets.keys()) {
    if (suit === 'low_s') continue;
    const teamId = index++ < (loss ? 2 : 5) ? 1 : 2;
    gs.declaredSuits.set(suit, { teamId, declaredBy: teamId === 1 ? guest : member });
    gs.scores['team' + teamId]++;
  }
  await db.query(
    "insert into rooms(id,code,invite_code,player_count,card_removal_variant,status,game_start_id) values($1,$2,$3,6,$5,'starting',$4)",
    [id, code, code, generation, variant],
  );
  await db.query("select save_game_update($1,$2,0,$3,null,$4,'in_progress')", [
    id,
    generation,
    randomUUID(),
    buildPersistedSnapshot(gs),
  ]);
  return { code, cards };
}

async function enter(page: Page, wire: Wire, code: string) {
  const start = wire.sockets.length;
  await page.goto('/game/' + code);
  await expect
    .poll(() => wire.sockets.slice(start).some((s) => findFrame(s, 'game_init')), { timeout: 20000 })
    .toBe(true);
  return wire.sockets.at(-1)!;
}

async function playRematch(first: GameSocket, second: GameSocket, host: Page, other: Page) {
  const initCount = first.frames.filter((frame) => frame.msg.type === 'game_init').length;
  await host.getByTestId('rematch-yes-btn').click();
  await expect(other.getByText('Waiting for the host to start.')).toBeVisible();
  await expect(other.getByRole('button', { name: 'Start Rematch' })).toHaveCount(0);
  expect(first.frames.filter(frame => frame.msg.type === 'game_init')).toHaveLength(initCount);
  await host.getByRole('button', { name: 'Start Rematch' }).click();
  await expect
    .poll(() => first.frames.filter((frame) => frame.msg.type === 'game_init').length)
    .toBeGreaterThan(initCount);
  const sockets = [first, second];
  const halfSuits: Map<string, string[]> = buildHalfSuitMap('remove_7s');
  let lastAction = '';
  await expect
    .poll(
      () => {
        const state = publicStateAt(first);
        if (state.status === 'completed') return true;
        const moves = state.declaredSuits.length;
        for (const socket of sockets) {
          const init = socket.frames.findLast((frame) => frame.msg.type === 'game_init')!.msg;
          if (init.myPlayerId !== state.currentTurnPlayerId || state.askHandoffFrom) continue;
          const since = socket.frames.slice(
            socket.frames.findLastIndex((frame) => frame.msg.type === 'game_init'),
          );
          const selection = since.findLast((frame) => frame.msg.type === 'post_declaration_timer');
          const handoff = since.findLast((frame) => frame.msg.type === 'post_declaration_turn_selected');
          if (
            selection &&
            selection.msg.declarerId === init.myPlayerId &&
            (!handoff || selection.at > handoff.at) &&
            lastAction !== 'choose' + selection.at
          ) {
            socket.server!.send(
              JSON.stringify({ type: 'choose_next_turn', chosenPlayerId: selection.msg.eligiblePlayers[0] }),
            );
            lastAction = 'choose' + selection.at;
            continue;
          }
          const hand = since.findLast((frame) => frame.msg.type === 'hand_update')?.msg.hand ?? init.myHand;
          const available = [...halfSuits].find(
            ([id, cards]) =>
              !state.declaredSuits.some((row: { halfSuitId: string }) => row.halfSuitId === id) &&
              cards.some((card) => hand.includes(card)),
          );
          if (!available) continue;
          const [halfSuitId, cards] = available;
          const key = init.myPlayerId + moves + halfSuitId;
          if (lastAction === key) continue;
          socket.server!.send(
            JSON.stringify({
              type: 'declare_suit',
              halfSuitId,
              assignment: Object.fromEntries(cards.map((card) => [card, init.myPlayerId])),
            }),
          );
          lastAction = key;
        }
        return false;
      },
      { timeout: 480000, intervals: [400, 800, 1200] },
    )
    .toBe(true);
}

test.describe('Reward trail on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('conceals future rewards and dismisses only a click or tap on the backdrop', async ({ page }) => {
    await page.route('**/api/rewards/catalog', route => route.fulfill({ json: [
      { id: 'last-train-home', games: 3, kind: 'deck' },
      { id: 'avatar-13', games: 5, kind: 'avatar' },
    ] }));
    await page.goto('/');
    const trigger = page.getByRole('button', { name: 'Rewards', exact: true });
    const trail = page.getByRole('dialog', { name: 'Reward trail' });
    for (const touch of [false, true]) {
      await trigger.click();
      const rows = trail.getByRole('listitem');
      await expect(rows.locator('strong')).toHaveText(['Mystery deck', 'Mystery avatar']);
      await expect(rows.locator('[data-mode="locked"] > svg')).toHaveCount(2);
      await expect(trail.getByRole('progressbar', { name: 'Mystery deck' })).toBeVisible();
      await trail.getByText('Mystery avatar', { exact: true }).tap();
      await expect(trail).toBeVisible();
      const bounds = (await trail.boundingBox())!;
      const y = bounds.y + bounds.height / 2;
      if (touch) await page.touchscreen.tap(2, y);
      else await page.mouse.click(2, y);
      await expect(trail).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
  });
});

test('remembers closed and unwrapped gifts across refreshes and opens the earned deck in Collection', async ({ page, context }) => {
  const file = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(file), 'Requires local Supabase');
  const env = parse(readFileSync(file));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const email = randomUUID() + '@example.test', password = randomUUID() + 'X1!';
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  const account = data.user!.id;
  try {
    await signIn(context, env.SUPABASE_ANON_KEY, email, password);
    await db.query('insert into reward_baselines(account_id,games) values($1,10) on conflict(account_id) do update set games=excluded.games', [account]);
    await db.query(`insert into reward_reveals(account_id, reward_id)
      select $1, id from reward_catalog where games <= 10 and id not in ('last-train-home', 'monsoon-matchbox')`, [account]);
    await page.goto('/');
    const gift = page.getByRole('dialog');
    await expect(gift.getByText('3 games', { exact: true })).toBeVisible();
    await gift.getByRole('button', { name: 'Close' }).click();
    await page.reload();
    await expect(gift.getByText('10 games', { exact: true })).toBeVisible();

    const seen = '**/api/rewards/seen/monsoon-matchbox';
    await page.route(seen, route => route.abort());
    await gift.getByRole('button', { name: 'Unwrap the deck' }).click();
    await expect(gift.getByRole('heading', { name: 'Monsoon Matchbox' })).toBeVisible();
    const retry = page.waitForRequest(request => request.url().endsWith('/seen/monsoon-matchbox'));
    await page.reload();
    await retry;
    const trail = page.getByRole('button', { name: 'Rewards', exact: true });
    await expect(trail).toBeVisible();
    await expect(gift).toHaveCount(0);

    await page.unroute(seen);
    await page.reload();
    await trail.click();
    await gift.getByRole('button', { name: 'Replay Monsoon Matchbox' }).click();
    await gift.getByRole('button', { name: 'Unwrap the deck' }).click();
    await gift.getByRole('link', { name: 'Collection' }).click();
    const deck = page.getByRole('region', { name: 'Preview Monsoon Matchbox', exact: true });
    await deck.getByRole('button', { name: 'Equip', exact: true }).click();
    await expect(deck.getByText('Equipped', { exact: true })).toBeVisible();
    await page.reload();
    await expect(deck.getByText('Equipped', { exact: true })).toBeVisible();
    await expect.poll(async () => {
      const result = await db.query('select reward_progress($1) as progress', [account]);
      return result.rows[0].progress.unseen;
    }).toEqual([]);
  } finally {
    await db.end();
    await admin.auth.admin.deleteUser(account);
  }
});

for (const action of ['Close', 'Unwrap the deck', 'Leave unopened'] as const) {
  test(`claims the first guest deck after choosing to ${action.toLowerCase()}`, async ({ page, context, browser, request }) => {
    const file = path.resolve(__dirname, '../../backend/.env');
    test.skip(!existsSync(file), 'Requires local Supabase');
    const env = parse(readFileSync(file));
    test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
    const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
    const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
    const rival = await browser.newContext({ baseURL: origin });
    await seedAnswer(rival);
    const password = randomUUID() + 'X1!';
    const users: string[] = [];
    async function newAccount() {
      const email = randomUUID() + '@example.test';
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) throw error;
      users.push(data.user!.id);
      return { email, id: data.user!.id };
    }
    try {
      const member = await newAccount(), claimant = await newAccount();
      await signIn(rival, env.SUPABASE_ANON_KEY, member.email, password);
      const key = randomUUID();
      const login = await request.post(api + '/auth/guest', { data: { displayName: 'Guest', recoveryKey: key } });
      expect(login.ok()).toBeTruthy();
      const { session } = await login.json();
      await context.addInitScript(key => {
        localStorage.setItem('literati_guest_session', JSON.stringify({ type: 'guest', displayName: 'Guest', sessionId: key, createdAt: Date.now() }));
      }, key);
      const opponent = await rival.newPage();
      const wire = await routeGameSocket(page), other = await routeGameSocket(opponent);
      const hand = await finalHand(db, session.sessionId, member.id, false);
      const [socket] = await Promise.all([enter(page, wire, hand.code), enter(opponent, other, hand.code)]);
      socket.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s',
        assignment: Object.fromEntries(hand.cards.map(card => [card, session.sessionId])) }));
      const gift = page.getByRole('dialog');
      await expect(gift.getByText('1 game', { exact: true })).toBeVisible({ timeout: 15000 });
      if (action !== 'Leave unopened') await gift.getByRole('button', { name: action }).click();
      if (action === 'Unwrap the deck') await expect(gift.getByRole('heading', { name: 'Impossible Hotel' })).toBeVisible();

      if (action === 'Unwrap the deck') {
        await page.route('**/api/rewards/claim', async route => {
          await route.fetch();
          await route.abort();
        }, { times: 1 });
      }
      await signIn(context, env.SUPABASE_ANON_KEY, claimant.email, password);
      const claim = page.waitForResponse(response => response.url().endsWith('/rewards/claim') && response.ok());
      await page.goto('/');
      const { progress } = await (await claim).json();
      expect(progress.owned).toEqual(['impossible-hotel']);
      expect(progress.unseen).toEqual(action === 'Leave unopened' ? ['impossible-hotel'] : []);
      await page.reload();
      await expect(page.getByRole('button', { name: 'Rewards', exact: true })).toBeVisible();
      if (action === 'Leave unopened') await expect(gift.getByRole('button', { name: 'Unwrap the deck' })).toBeVisible();
      else await expect(gift).toHaveCount(0);

      await page.goto('/settings');
      await page.getByText('Collection', { exact: true }).click();
      const deck = await _previewReward(page, 'Impossible Hotel', 'Decks');
      await deck.getByRole('button', { name: 'Equip', exact: true }).click();
      await expect(deck.getByText('Equipped', { exact: true })).toBeVisible();
    } finally {
      await rival.close();
      await db.end();
      for (const id of users) await admin.auth.admin.deleteUser(id);
    }
  });
}

test('saves ten guest finishes and equips earned rewards across two browsers', async ({ browser, request }) => {
  test.setTimeout(600000);
  const envFile = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(envFile), 'Requires the disposable local Supabase stack');
  const env = parse(readFileSync(envFile));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const password = randomUUID() + 'a1!';
  async function account() {
    const email = randomUUID() + '@example.test';
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    return { id: data.user!.id, email };
  }
  const member = await account(),
    owner = await account();
  const key = randomUUID();
  const guestResponse = await request.post(api + '/auth/guest', {
    data: { displayName: 'Guest', recoveryKey: key },
  });
  expect(guestResponse.ok()).toBeTruthy();
  const { session } = await guestResponse.json();
  let first = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
  await seedAnswer(first);
  const second = await browser.newContext({ baseURL: origin });
  await seedAnswer(second);
  try {
    await signIn(second, env.SUPABASE_ANON_KEY, member.email, password);
    await first.addInitScript((key) => {
      if (!localStorage.getItem('literati_guest_session'))
        localStorage.setItem(
          'literati_guest_session',
          JSON.stringify({ type: 'guest', displayName: 'Guest', sessionId: key, createdAt: Date.now() }),
        );
    }, key);
    let page = await first.newPage(),
      wire = await routeGameSocket(page);
    const opponent = await second.newPage(),
      other = await routeGameSocket(opponent);
    for (const n of [1, 2, 3, 4, 6, 7, 8, 9, 10]) {
      const { code, cards } = await finalHand(db, session.sessionId, member.id, n === 1);
      const [socket, observer] = await Promise.all([enter(page, wire, code), enter(opponent, other, code)]);
      if (n === 1) {
        for (const newcomer of [page, opponent]) {
          await expect(newcomer.locator('[style*="/cards/svg/"]:visible').first()).toBeVisible();
        }
        await page.route('**/api/rewards/guest', (route) => route.fulfill({ status: 401, body: '{}' }));
      }
      socket.server!.send(
        JSON.stringify({
          type: 'declare_suit',
          halfSuitId: 'low_s',
          assignment: Object.fromEntries(cards.map((c) => [c, session.sessionId])),
        }),
      );
      await expect.poll(() => !!findFrame(socket, 'reward_receipt')).toBe(true);
      expect(findFrame(observer, 'reward_receipt')).toBeUndefined();
      if (n === 1) {
        await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
        await expect(page.getByRole('button', { name: 'Sign in to claim Impossible Hotel' })).toBeVisible({
          timeout: 10000,
        });
        await page.unroute('**/api/rewards/guest');
      }
      await expect
        .poll(() =>
          page.evaluate(
            () => Object.keys(localStorage).filter((k) => k.startsWith('literati.reward.receipt.')).length,
          ),
        )
        .toBe(n);
      if (n === 1) {
        await expect(page.getByText('You earned Impossible Hotel for finishing your first game.')).toBeVisible({ timeout: 12000 });
        const trail = page.getByRole('list', { name: 'Reward trail' });
        await expect(trail.locator('small')).toHaveText(['1 game', '3 games', '5 games']);
        await expect(trail.locator('strong')).toHaveText(['Impossible Hotel', 'Mystery deck', 'Mystery avatar']);
      }
      if (n === 4) {
        await playRematch(socket, observer, page, opponent);
        await expect
          .poll(() =>
            page.evaluate(
              () => Object.keys(localStorage).filter((k) => k.startsWith('literati.reward.receipt.')).length,
            ),
          )
          .toBe(5);
      }
      if (n === 9) {
        await expect(page.getByText('One more game to unlock your next reward.')).toBeVisible({ timeout: 15000 });
        await expect(page.getByRole('list', { name: 'Reward trail' }).locator('small')).toHaveText(['5 games', '10 games', '15 games']);
      }
      if (n === 10) {
        await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
        await expect(page.getByText('Monsoon Matchbox', { exact: true }).first()).toBeVisible({ timeout: 15000 });
        await expect(page.getByText('Sign in to equip', { exact: true })).toBeVisible();
      }
      if (n === 3) {
        const state = await first.storageState();
        await first.close();
        first = await browser.newContext({
          baseURL: origin,
          storageState: state,
          viewport: { width: 390, height: 844 },
        });
        await seedAnswer(first);
        page = await first.newPage();
        wire = await routeGameSocket(page);
        await enter(page, wire, code);
        await expect(page.getByText('Sign in to equip', { exact: true })).toBeVisible();
      }
    }
    const receipts = await page.evaluate(() =>
      Object.keys(localStorage)
        .filter((k) => k.startsWith('literati.reward.receipt.'))
        .map((k) => k.slice('literati.reward.receipt.'.length)),
    );
    let firstClaim = true;
    await page.route('**/api/rewards/claim', async (route) => {
      if (!firstClaim) return route.continue();
      firstClaim = false;
      await route.fetch();
      await route.abort();
    });
    const token = await signIn(first, env.SUPABASE_ANON_KEY, owner.email, password);
    await page.goto('/');
    await expect(page.getByRole('status').filter({ hasText: '10 games saved' }).first()).toBeVisible({
      timeout: 20000,
    });
    await page.goto('/settings');
    await page.getByText('Collection', { exact: true }).click();
    for (const name of ['Impossible Hotel', 'Sly', 'Monsoon Matchbox', 'Last Train Home']) {
      const item = await _previewReward(page, name, name === 'Sly' ? 'Avatars' : 'Decks');
      await item.getByRole('button', { name: 'Equip', exact: true }).click();
      await expect(item.getByText('Equipped', { exact: true })).toBeVisible();
    }
    const again = await request.post(api + '/rewards/claim', {
      headers: { Authorization: 'Bearer ' + token },
      data: { receipts },
    });
    expect(await again.json()).toMatchObject({
      added: 0,
      progress: { total: 10, unseen: ['last-train-home', 'avatar-13'], equipped: { avatarId: 'avatar-13', deckId: 'last-train-home' } },
    });
    const fresh = await browser.newContext({ baseURL: origin });
    await seedAnswer(fresh);
    try {
      await signIn(fresh, env.SUPABASE_ANON_KEY, owner.email, password);
      const device = await fresh.newPage();
      await device.goto('/settings');
      await device.getByText('Collection', { exact: true }).click();
      for (const [name, kind] of [['Sly', 'Avatars'], ['Last Train Home', 'Decks']] as const) {
        const item = await _previewReward(device, name, kind);
        await expect(item.getByText('Equipped', { exact: true })).toBeVisible();
      }
    } finally {
      await fresh.close();
    }
    const hand = await finalHand(db, owner.id, member.id, false, 'avatar-13');
    const [socket] = await Promise.all([enter(page, wire, hand.code), enter(opponent, other, hand.code)]);
    for (const client of [page, opponent])
      await expect(client.locator('.speech-avatar[data-creature="sly"]').first()).toBeVisible();
    socket.server!.send(
      JSON.stringify({ type: 'ask_card', targetPlayerId: member.id, cardId: hand.cards[5] }),
    );
    await expect.poll(() => !!findFrame(socket, 'ask_result')).toBe(true);
    for (const client of [page, opponent])
      await expect(
        client.getByText(/steal your|Slide the|you’re hiding|relieve you|six of spades/i).first(),
      ).toBeVisible();
  } finally {
    await first.close();
    await second.close();
    await db.end();
  }
});

test('combines two account games with three guest games and deals the equipped items from the lobby', async ({
  browser,
  request,
}) => {
  const envFile = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(envFile), 'Requires local Supabase');
  const env = parse(readFileSync(envFile));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
  const email = randomUUID() + '@example.test',
    password = randomUUID() + 'X1!';
  const owner = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (owner.error) throw owner.error;
  const host = await browser.newContext({ baseURL: origin });
  await seedAnswer(host);
  const guest = await browser.newContext({ baseURL: origin });
  await seedAnswer(guest);
  try {
    const token = await signIn(host, env.SUPABASE_ANON_KEY, email, password);
    const headers = { Authorization: 'Bearer ' + token };
    await db.query('insert into reward_baselines(account_id,games) values($1,2) on conflict(account_id) do update set games=excluded.games', [owner.data.user.id]);
    expect((await (await request.get(api + '/rewards/me', { headers })).json()).owned).toEqual(['impossible-hotel']);
    const rows = await db.query(
      'insert into reward_finishes(match_generation,seat_player_id,receipt) select gen_random_uuid(),$1,gen_random_uuid() from generate_series(1,3) returning receipt',
      [randomUUID()],
    );
    const claim = await request.post(api + '/rewards/claim', {
      headers,
      data: { receipts: rows.rows.map((row) => row.receipt) },
    });
    expect(await claim.json()).toMatchObject({ added: 3, progress: { total: 5 } });
    const equipment = await request.patch(api + '/rewards/equipment', {
      headers,
      data: { avatarId: 'avatar-13', deckId: 'last-train-home' },
    });
    expect(equipment.ok()).toBeTruthy();
    const page = await host.newPage(),
      opponent = await guest.newPage();
    const wire = await routeGameSocket(page),
      other = await routeGameSocket(opponent);
    await page.goto('/');
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: /Play now!/ }).click();
    await page.getByRole('button', { name: 'Create Room', exact: true }).click();
    await expect(page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
    await opponent.goto(page.url());
    await opponent.getByTestId('join-name-input').fill('Second player');
    await opponent.getByTestId('join-room-btn').click();
    await expect(page.getByTestId('lobby-player-count')).toHaveText(/^2\/6/);
    await opponent.getByText('Collection', { exact: true }).click();
    await opponent.getByRole('button', { name: 'Decks', exact: true }).click();
    const decks = opponent.getByRole('group', { name: 'Decks', exact: true });
    await expect(opponent.getByRole('region', { name: 'Preview Classic' })).toBeVisible();
    await expect(decks.getByRole('button', { name: /Mystery deck/ }).first()).toBeDisabled();
    await expect(decks.locator('button:enabled')).toHaveCount(1);
    await expect(decks.locator('[data-mode="locked"] > svg').first()).toBeVisible();
    for (const name of ['Monsoon Matchbox', 'Museum of Small Disasters', 'One Square of Garden']) {
      await expect(decks.getByText(name, { exact: true })).toHaveCount(0);
    }
    await page.getByTestId('start-game-btn').click();
    for (const connection of [wire, other])
      await expect
        .poll(() => connection.sockets.some((socket) => findFrame(socket, 'game_init')), { timeout: 30000 })
        .toBe(true);
    for (const player of [page, opponent])
      await expect(player.locator('.speech-avatar[data-creature="sly"]').first()).toBeVisible();
    await expect(page.locator('[style*="last-train-home-48"]').first()).toBeVisible();
    await expect(opponent.locator('[style*="/cards/svg/"]').first()).toBeVisible();
  } finally {
    await Promise.all([host.close(), guest.close(), db.end()]);
  }
});

test('renders Sly grabbing the seven for both players', async () => {
  const envFile = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(envFile), 'Requires local Supabase');
  const env = parse(readFileSync(envFile));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
  const clients = [];
  try {
    for (let index = 0; index < 2; index++) {
      const password = randomUUID() + 'a1!',
        email = randomUUID() + '@example.test';
      const owner = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      const id = owner.data.user!.id;
      if (index === 0) {
        await db.query('insert into reward_baselines(account_id,games) values($1,5) on conflict(account_id) do update set games=excluded.games', [id]);
        await db.query(
          "update user_profiles set avatar_id='avatar-13',deck_id='last-train-home' where id=$1",
          [id],
        );
      }
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
      await seedAnswer(context);
      await signIn(context, env.SUPABASE_ANON_KEY, email, password);
      const page = await context.newPage(),
        wire = await routeGameSocket(page);
      clients.push({ id, page, wire, context });
    }
    const [a, b] = clients;
    const hand = await finalHand(db, a.id, b.id, false, 'avatar-13', 'remove_2s');
    const [sock] = await Promise.all(clients.map((c) => enter(c.page, c.wire, hand.code)));
    expect(hand.cards[5]).toBe('7_s');
    const hotelSeven = b.page.getByLabel('7 of Spades', { exact: true }).first();
    await expect(hotelSeven).toBeVisible();
    const centerPips = 'svg path[transform^="scale"]';
    await expect(hotelSeven.locator(centerPips)).toHaveCount(7);
    for (const c of clients) await expect(c.page.locator('[data-creature="sly"]').first()).toBeVisible();
    const animations = clients.map((c) =>
      c.page.locator('canvas.story-pickup[data-creature="sly"]').waitFor({ state: 'attached', timeout: 18000 }),
    );
    sock.server!.send(JSON.stringify({ type: 'ask_card', targetPlayerId: b.id, cardId: '7_s' }));
    await Promise.all(animations);
    const trainSeven = a.page.locator('[style*="7_of_spades"]').first();
    await expect(trainSeven).toBeVisible();
    await expect(trainSeven.locator(centerPips)).toHaveCount(0);
    await expect(trainSeven.locator('svg text')).toHaveCount(2);
  } finally {
    await Promise.all(clients.map((c) => c.context.close()));
    await db.end();
    await browser.close();
  }
});

test('keeps the room avatar until the owner explicitly equips Sly on results', async ({ browser }) => {
  const file = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(file), 'Requires local Supabase');
  const env = parse(readFileSync(file));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const clients = [];
  try {
    for (let i = 0; i < 2; i++) {
      const email = randomUUID() + '@example.test', password = randomUUID() + 'X1!';
      const owner = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (owner.error) throw owner.error;
      const context = await browser.newContext({ baseURL: origin });
      await seedAnswer(context);
      await signIn(context, env.SUPABASE_ANON_KEY, email, password);
      const page = await context.newPage();
      clients.push({ id: owner.data.user.id, page, wire: await routeGameSocket(page), context });
    }
    const [owner, opponent] = clients;
    await db.query('insert into reward_baselines(account_id,games) values($1,5) on conflict(account_id) do update set games=excluded.games', [owner.id]);
    for (const equipOnResults of [false, true]) {
      await db.query('update user_profiles set avatar_id=$2 where id=$1', [owner.id, equipOnResults ? 'avatar-1' : 'avatar-13']);
      const hand = await finalHand(db, owner.id, opponent.id, false, 'avatar-8', 'remove_7s', false);
      const [sock] = await Promise.all(clients.map(c => enter(c.page, c.wire, hand.code)));
      sock.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s', assignment: Object.fromEntries(hand.cards.map(c => [c, owner.id])) }));
      await expect.poll(() => !!findFrame(sock, 'rematch_vote_update')).toBe(true);
      if (equipOnResults) {
        const saved = owner.page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/rewards/equipment'));
        await owner.page.getByRole('button', { name: 'Equip Sly', exact: true }).click();
        expect((await saved).ok()).toBe(true);
      }
      await owner.page.getByTestId('rematch-yes-btn').click();
      await owner.page.getByRole('button', { name: 'Start Rematch' }).click();
      await expect.poll(() => sock.frames.filter(f => f.msg.type === 'game_init').length).toBe(2);
      const rematch = sock.frames.findLast(f => f.msg.type === 'game_init')!.msg;
      expect(rematch.players.find((p: { playerId: string }) => p.playerId === owner.id).avatarId).toBe(equipOnResults ? 'avatar-13' : 'avatar-8');
    }
  } finally {
    await Promise.all(clients.map(c => c.context.close()));
    await db.end();
  }
});

test('unlocks Monsoon at ten and renders the same seven in each player’s equipped deck', async ({ browser }) => {
  const file = path.resolve(__dirname, '../../backend/.env');
  test.skip(!existsSync(file), 'Requires local Supabase');
  const env = parse(readFileSync(file));
  test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
  const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
  const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
  const clients = [];
  try {
    for (const games of [8, 11]) {
      const email = randomUUID() + '@example.test', password = randomUUID() + 'X1!';
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) throw error;
      const id = data.user!.id;
      await db.query('insert into reward_baselines(account_id,games) values($1,$2) on conflict(account_id) do update set games=excluded.games', [id, games]);
      const context = await browser.newContext({ baseURL: origin });
      await seedAnswer(context);
      await signIn(context, env.SUPABASE_ANON_KEY, email, password);
      const page = await context.newPage();
      clients.push({ id, context, page, wire: await routeGameSocket(page) });
      await page.goto('/settings');
      await page.getByText('Collection', { exact: true }).click();
      if (games === 8) {
        await page.getByRole('button', { name: 'Decks', exact: true }).click();
        const decks = page.getByRole('group', { name: 'Decks', exact: true });
        await expect(decks.getByRole('button', { name: 'Preview Last Train Home' })).toBeEnabled();
        await expect(decks.getByRole('button', { name: /Mystery deck/ }).first()).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Preview Monsoon Matchbox' })).toHaveCount(0);
        await expect(page.locator('[style*="monsoon-matchbox-sevens"]')).toHaveCount(0);
      } else {
        const item = await _previewReward(page, 'Monsoon Matchbox', 'Decks');
        await expect(item.locator('[style*="monsoon-matchbox-sevens"]')).toBeVisible();
        await expect(item.getByRole('button', { name: 'Equip', exact: true })).toBeVisible();
        const train = await _previewReward(page, 'Last Train Home', 'Decks');
        await train.getByRole('button', { name: 'Equip', exact: true }).click();
        await expect(train.getByText('Equipped', { exact: true })).toBeVisible();
      }
    }
    const [owner, opponent] = clients;
    for (const total of [9, 10]) {
      const hand = await finalHand(db, owner.id, opponent.id, false, 'avatar-1', 'remove_7s', false);
      const [socket] = await Promise.all(clients.map(c => enter(c.page, c.wire, hand.code)));
      socket.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s',
        assignment: Object.fromEntries(hand.cards.map(card => [card, owner.id])) }));
      if (total === 9) {
        await expect(owner.page.getByText('One more game to unlock your next reward.')).toBeVisible({ timeout: 15000 });
        await expect(owner.page.getByRole('dialog')).toHaveCount(0);
        const trail = owner.page.getByRole('list', { name: 'Reward trail' });
        await expect(trail.locator('strong')).toHaveText(['Sly', 'Mystery deck', 'Mystery avatar']);
        await expect(trail.locator('[data-mode="locked"] > svg')).toHaveCount(2);
        await expect(trail.locator('[data-mode="thumbnail"]')).toHaveCount(1);
      } else {
        const gift = owner.page.getByRole('dialog');
        await gift.getByRole('button', { name: 'Unwrap the deck' }).click();
        await expect(gift.getByRole('heading', { name: 'Monsoon Matchbox' })).toBeVisible();
        await gift.getByRole('button', { name: 'Collection' }).click();
        const preview = owner.page.getByRole('region', { name: 'Preview Monsoon Matchbox' });
        await preview.getByRole('button', { name: 'Equip', exact: true }).click();
        await expect(preview.getByText('Equipped', { exact: true })).toBeVisible();
        await expect(owner.page).toHaveURL(new RegExp('/game/' + hand.code + '$'));
      }
    }
    const hand = await finalHand(db, owner.id, opponent.id, false, 'avatar-1', 'remove_2s', false, true);
    const [socket] = await Promise.all(clients.map(c => enter(c.page, c.wire, hand.code)));
    expect(hand.cards[2]).toBe('7_s');
    socket.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s',
      assignment: Object.fromEntries(hand.cards.map(card => [card, owner.id])) }));
    const reveal = (page: Page) => page.getByRole('region', { name: 'Declared cards by actual holder' });
    for (const [client, asset] of [[owner, 'monsoon-matchbox-sevens'], [opponent, '7_of_spades']] as const) {
      const atlas = client === owner ? 'monsoon-matchbox-48' : 'last-train-home-48';
      const five = reveal(client.page).getByLabel('5 of Spades', { exact: true });
      await expect(five.locator(`[style*="${atlas}"]`)).toBeVisible();
      const seven = reveal(client.page).getByLabel('7 of Spades', { exact: true });
      const face = seven.locator(`[style*="${asset}"]`);
      await expect(face).toBeVisible();
      await expect(face.locator('svg text')).toHaveCount(2);
      if (client === owner) await expect(face).toHaveCSS('background-position', '100% 0%');
    }
  } finally {
    await Promise.all(clients.map(c => c.context.close()));
    await db.end();
  }
});

for (const cast of [
  [
    { id: 'avatar-14', voice: 'mango', games: 15, deck: 'monsoon-matchbox' },
    { id: 'avatar-2', voice: 'crab', games: 0, deck: 'classic' },
  ],
  [
    { id: 'avatar-15', voice: 'agent-hue', games: 40, deck: 'museum-of-small-disasters' },
    { id: 'avatar-16', voice: 'sir-stretchalot', games: 60, deck: 'one-square-of-garden' },
  ],
]) {
  test(`plays ${cast[0].voice} and ${cast[1].voice} on two phones with personal decks`, async ({}, testInfo) => {
    const file = path.resolve(__dirname, '../../backend/.env');
    test.skip(!existsSync(file), 'Requires local Supabase');
    const env = parse(readFileSync(file));
    test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
    const words: Record<string, string> = {};
    for (const { voice, games } of cast) {
      if (games) Object.assign(words, JSON.parse(readFileSync(path.resolve(__dirname, `../../frontend/src/locales/en-${voice}.json`), 'utf8')));
    }
    const browser = await chromium.launch({
      channel: 'chrome', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
    });
    const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
    const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY);
    const clients = [];
    try {
      for (const player of cast) {
        const email = randomUUID() + '@example.test', password = randomUUID() + 'X1!';
        const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
        if (error) throw error;
        const id = data.user!.id;
        const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
        await seedAnswer(context);
        await signIn(context, env.SUPABASE_ANON_KEY, email, password);
        if (player.games) {
          await db.query('insert into reward_baselines(account_id,games) values($1,$2) on conflict(account_id) do update set games=excluded.games', [id, player.games]);
          await db.query('update user_profiles set avatar_id=$2,deck_id=$3 where id=$1', [id, player.id, player.deck]);
        }
        const page = await context.newPage();
        const scheduled: { clip: string; phase: string; cardId: string; voiceEventId: string }[] = [];
        const finished = new Set<string>();
        page.on('console', message => {
          if (!message.text().startsWith('[table-voice] ')) return;
          const event = JSON.parse(message.text().slice('[table-voice] '.length));
          if (event.event === 'scheduled') scheduled.push(event);
          if (event.event === 'ended' && !event.interrupted) finished.add(event.voiceEventId + ':' + event.clip);
        });
        clients.push({ ...player, context, page, id, wire: await routeGameSocket(page), scheduled, finished });
      }
      const [owner, other] = clients;
      const hand = await finalHand(db, owner.id, other.id, false, cast[0].id, 'remove_2s', false, true, cast[1].id);
      const sockets = await Promise.all(clients.map(c => enter(c.page, c.wire, hand.code)));
      for (const { page } of clients) {
        for (const player of cast) await expect(page.locator(`.speech-avatar[data-creature="${player.voice}"]`).first()).toBeVisible();
        await expect(page.locator('aside').filter({ hasText: 'Unlocked' })).toHaveCount(0);
        await page.keyboard.press('Shift');
      }
      const [firstCard, missingCard] = [hand.cards[2], hand.cards[5]];
      expect(firstCard).toBe('7_s');
      for (const [asker, cardId, phase] of [
        [0, firstCard, 'ask'], [0, missingCard, 'ask'], [1, firstCard, 'given'], [1, missingCard, 'denied'],
      ] as const) {
        const socket = sockets[asker], start = socket.frames.length;
        const grips = clients.map(async ({ page, deck }) => {
          if (cardId !== firstCard || !cast[asker].games) return;
          const snapshot = await page.waitForFunction(creature => {
            const pickup = document.querySelector(`.game-table-space canvas.story-pickup[data-creature="${creature}"]`);
            if (!pickup) return;
            const transfer = document.querySelector('.game-table-space [data-testid="card-flight-card"][data-retrieving="story"]');
            const card = transfer?.querySelector('.card-flight-face');
            if (!card || !card.getBoundingClientRect().width) return;
            const face = card.firstElementChild!;
            const style = getComputedStyle(face);
            return {
              label: card.getAttribute('aria-label'),
              art: face.querySelector<HTMLElement>('[style]')?.style.backgroundImage || style.backgroundImage,
              position: style.backgroundPosition,
              markings: face.querySelectorAll('svg text').length,
            };
          }, cast[asker].voice, { timeout: 15000 });
          const face = await snapshot.jsonValue();
          expect(face.label).toBe('7 of Spades');
          expect(face.markings).toBe(2);
          if (deck === 'classic') expect(face.art).toContain('/cards/svg/7_of_spades.svg');
          else {
            expect(face.art).toContain(deck + '-sevens');
            expect(face.position).toBe('100% 0%');
          }
        });
        const hiddenBack = cardId === firstCard && cast[1].games
          ? clients[asker].page.waitForFunction(() => {
            const back = document.querySelector('[data-testid="card-flip-back"] [role="img"]');
            return back && /hotel-back/.test(getComputedStyle(back).backgroundImage) &&
              !back.childElementCount && back.getAttribute('aria-label') === 'Card (face down)';
          }, null, { timeout: 15000 }) : Promise.resolve();
        socket.server!.send(JSON.stringify({ type: 'ask_card', cardId, targetPlayerId: clients[1 - asker].id }));
        await expect.poll(() => socket.frames.slice(start).some(f => f.msg.type === 'ask_result')).toBe(true);
        const result = socket.frames.slice(start).find(f => f.msg.type === 'ask_result')!.msg;
        expect(result.success).toBe(cardId === firstCard);
        if (asker === 0 && result.success) {
          socket.server!.send(JSON.stringify({ type: 'ask_card', cardId: missingCard, targetPlayerId: other.id }));
          await expect.poll(() => socket.frames.slice(start).some(f => f.msg.code === 'ASK_RESOLVING')).toBe(true);
          expect(socket.frames.slice(start).filter(f => f.msg.type === 'ask_result')).toHaveLength(1);
        }
        const reply = result.success ? 'given' : 'denied';
        const phases = cast[1].games ? ['ask', reply] : [phase];
        const captions = clients.map(async client => {
          const clips: string[] = [];
          for (const cue of phases) {
            const recording = () => client.scheduled.find(s => s.phase === cue && s.voiceEventId === result.voiceEventId);
            await expect.poll(recording, { timeout: 18000 }).toBeTruthy();
            const { clip } = recording()!;
            const speaker = cast[cue === 'ask' ? asker : 1 - asker].voice;
            expect(clip.split('/')[0]).toBe(speaker);
            if (cue === 'ask') expect(clip.split('/').at(-1)).toBe(cardId);
            expect(words[clip]).toBeTruthy();
            await expect(client.page.getByTestId(cue + '-speech-bubble-text')).toHaveText(words[clip]);
            clips.push(clip);
          }
          return clips;
        });
        const [clips] = await Promise.all([Promise.all(captions), Promise.all(grips), hiddenBack]);
        expect(clips[0]).toEqual(clips[1]);
        for (const client of clients) {
          await expect.poll(() => clips[0].every(clip => client.finished.has(result.voiceEventId + ':' + clip)), { timeout: 15000 }).toBe(true);
        }
        await expect.poll(() => !publicStateAt(socket).askHandoffFrom, { timeout: 15000 }).toBe(true);
      }
      if (cast[0].id === 'avatar-15') {
        const progress = await db.query('select reward_progress($1) as rewards', [owner.id]);
        expect(progress.rows[0].rewards.unseen).toContain('avatar-15');
        const finish = await finalHand(db, owner.id, other.id, false, cast[0].id, 'remove_2s', false, false, cast[1].id);
        const [last] = await Promise.all(clients.map(c => enter(c.page, c.wire, finish.code)));
        last.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s',
          assignment: Object.fromEntries(finish.cards.map(card => [card, owner.id])) }));
        for (const client of clients) {
          await expect(client.page.getByText('Collection', { exact: true })).toBeVisible({ timeout: 15000 });
          await expect(client.page.getByRole('dialog')).toHaveCount(0);
          await client.page.goto('/');
          await expect(client.page.getByRole('dialog').getByRole('button', { name: 'Unwrap the deck' })).toBeVisible();
        }
      }
      for (const client of clients) {
        await testInfo.attach(client.voice + '-playback', { body: JSON.stringify(client.scheduled, null, 2), contentType: 'application/json' });
      }
    } finally {
      await browser.close();
      await db.end();
    }
  });
}

for (const [name, rewardId, milestone, introCreature] of [
  ['Mango', 'avatar-14', 15, 'mango'],
  ['Museum of Small Disasters', 'museum-of-small-disasters', 25, 'mango'],
  ['Saturday Morning', 'saturday-morning', 30, 'mango'],
  ['Agent Hue', 'avatar-15', 40, 'agent-hue'],
  ['One Square of Garden', 'one-square-of-garden', 50, 'agent-hue'],
  ['Sir Stretchalot', 'avatar-16', 60, 'sir-stretchalot'],
] as const) {
  test(`unlocks ${name} from guest results and recognizes an existing owner once`, async ({ browser, request }, testInfo) => {
    const file = path.resolve(__dirname, '../../backend/.env');
    test.skip(!existsSync(file), 'Requires local Supabase');
    const env = parse(readFileSync(file));
    test.skip(env.SUPABASE_URL !== localAuth, 'Requires local Supabase');
    const admin = createClient(localAuth, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const db = new Pool({ connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
    const guest = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
    await seedAnswer(guest);
    const member = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await seedAnswer(member);
    const password = randomUUID() + 'X1!';
    async function account() {
      const email = randomUUID() + '@example.test';
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) throw error;
      return { id: data.user!.id, email };
    }
    try {
      const existing = await account(), claimant = await account();
      await db.query('insert into reward_baselines(account_id,games) values($1,$2) on conflict(account_id) do update set games=excluded.games', [existing.id, milestone + 1]);
      await signIn(member, env.SUPABASE_ANON_KEY, existing.email, password);
      const ownerPage = await member.newPage(), ownerWire = await routeGameSocket(ownerPage);
      await ownerPage.goto('/settings');
      const messages = JSON.parse(readFileSync(path.resolve(__dirname, `../../frontend/src/locales/en-${introCreature}.json`), 'utf8'));
      const kind = rewardId.startsWith('avatar-') ? 'Avatars' : 'Decks';
      await expect(ownerPage.getByRole('dialog')).toHaveCount(0);
      await ownerPage.getByText('Collection', { exact: true }).click();
      const ownerItem = await _previewReward(ownerPage, name, kind);
      if (kind === 'Decks') {
        const thumbnail = ownerPage.getByRole('button', { name: 'Preview ' + name, exact: true });
        await _expectDeckArt(thumbnail, rewardId, 'thumbnail');
        await _expectDeckArt(ownerItem, rewardId, 'fan');
        const previewPath = testInfo.outputPath(rewardId + '.png');
        await ownerItem.screenshot({ path: previewPath });
        await testInfo.attach(rewardId, { path: previewPath, contentType: 'image/png' });
      }
      await ownerItem.getByRole('button', { name: 'Equip', exact: true }).click();
      await expect(ownerItem.getByText('Equipped', { exact: true })).toBeVisible();
      await ownerPage.reload();
      await ownerPage.getByText('Collection', { exact: true }).click();
      await _previewReward(ownerPage, name, kind);
      await expect(ownerItem.getByText('Equipped', { exact: true })).toBeVisible();
      await ownerPage.goto('/');
      const gift = ownerPage.getByRole('dialog');
      for (;;) {
        const open = gift.getByRole('button', { name: /^(Unwrap the deck|Meet your avatar)$/ });
        await open.click();
        const last = await gift.getByRole('heading', { name, exact: true }).isVisible();
        if (last && kind === 'Avatars')
          await expect(gift.getByText(messages[introCreature + '/unlock'], { exact: true })).toBeVisible();
        if (last) {
          if (kind === 'Decks') await _expectDeckArt(gift, rewardId, 'fan');
          await gift.getByRole('link', { name: 'Collection' }).click();
          break;
        }
        await gift.getByRole('button', { name: 'Open next gift' }).click();
      }
      await expect(ownerItem.getByText('Equipped', { exact: true })).toBeVisible();
      await ownerPage.goto('/');
      await expect(ownerPage.getByRole('button', { name: 'Rewards', exact: true })).toBeVisible();
      await expect(gift).toHaveCount(0);
      if (kind === 'Decks') {
        await ownerPage.getByRole('button', { name: 'Rewards', exact: true }).click();
        await _expectDeckArt(gift.getByRole('listitem').filter({ hasText: name }), rewardId, 'thumbnail');
        await gift.getByRole('button', { name: 'Close' }).click();
      }

      const key = randomUUID();
      const login = await request.post(api + '/auth/guest', { data: { displayName: 'Guest', recoveryKey: key } });
      expect(login.ok()).toBeTruthy();
      const { session } = await login.json();
      await db.query('insert into reward_finishes(match_generation,seat_player_id,receipt) select gen_random_uuid(),$1,gen_random_uuid() from generate_series(1,$2::int)', [session.sessionId, milestone - 2]);
      await guest.addInitScript(key => {
        localStorage.setItem('literati_guest_session', JSON.stringify({ type: 'guest', displayName: 'Guest', sessionId: key, createdAt: Date.now() }));
      }, key);
      const guestPage = await guest.newPage(), guestWire = await routeGameSocket(guestPage);
      for (const count of [milestone - 1, milestone]) {
        const hand = await finalHand(db, session.sessionId, existing.id, false);
        const [socket] = await Promise.all([enter(guestPage, guestWire, hand.code), enter(ownerPage, ownerWire, hand.code)]);
        socket.server!.send(JSON.stringify({ type: 'declare_suit', halfSuitId: 'low_s',
          assignment: Object.fromEntries(hand.cards.map(card => [card, session.sessionId])) }));
        const headline = count < milestone ? 'One more game to unlock your next reward.'
          : milestone === 60 ? 'Congratulations! You’ve unlocked every reward.' : `Unlocked ${name}`;
        if (count < milestone) {
          await expect(guestPage.getByText(headline, { exact: true })).toBeVisible({ timeout: 15000 });
          await guestPage.getByText('Collection', { exact: true }).click();
          await guestPage.getByRole('button', { name: kind, exact: true }).click();
          const mystery = kind === 'Decks' ? 'Mystery deck' : 'Mystery avatar';
          await expect(guestPage.getByRole('button', { name: `${mystery} ${milestone} games`, exact: true })).toBeDisabled();
          await expect(guestPage.getByRole('region', { name: 'Preview ' + name, exact: true })).toHaveCount(0);
          await expect(guestPage.getByRole('button', { name: 'Preview ' + name, exact: true })).toHaveCount(0);
          continue;
        }
        const gift = guestPage.getByRole('dialog');
        await gift.getByRole('button', { name: kind === 'Decks' ? 'Unwrap the deck' : 'Meet your avatar' }).click();
        await expect(gift.getByRole('heading', { name, exact: true })).toBeVisible();
        await gift.getByRole('button', { name: 'Collection' }).click();
        await expect(guestPage.getByText(headline, { exact: true })).toBeVisible({ timeout: 15000 });
        const item = guestPage.getByRole('region', { name: 'Preview ' + name, exact: true });
        await expect(item.getByText(`${count} of ${milestone} games`)).toBeVisible();
        if (rewardId.startsWith('avatar-')) {
          await expect(item.getByText(en.avatarRoles[introCreature], { exact: true })).toBeVisible();
          await expect(item.getByText(messages[introCreature + '/preview'], { exact: true })).toHaveCount(0);
          await expect(item.locator('iframe')).toHaveCount(0);
          await expect(item.locator('[data-creature="' + introCreature + '"]')).toBeVisible();
        } else {
          await _expectDeckArt(item, rewardId, 'fan');
        }
        await expect(item.getByRole('button', { name: 'Equip', exact: true })).toHaveCount(0);
        await expect(guestPage.getByRole('button', { name: 'Sign in to equip' })).toBeVisible();
      }
      await signIn(guest, env.SUPABASE_ANON_KEY, claimant.email, password);
      await guestPage.goto('/settings');
      await guestPage.getByText('Collection', { exact: true }).click();
      await expect(guestPage.getByRole('status').filter({ hasText: milestone + ' games saved' }).first()).toBeVisible();
      const earned = await _previewReward(guestPage, name, kind);
      await earned.getByRole('button', { name: 'Equip', exact: true }).click();
      await expect(earned.getByText('Equipped', { exact: true })).toBeVisible();
    } finally {
      await Promise.all([guest.close(), member.close()]);
      await db.end();
    }
  });
}

import { expect, test as base, type APIRequestContext, type BrowserContext, type Locator, type Page, type ViewportSize } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { buildCardToHalfSuitMap, buildHalfSuitMap } from '../../backend/src/game/halfSuits';
import { generatedName } from '../../backend/src/safety/names';
import stockReplies from '../../frontend/src/locales/en-avatar-replies.json';
import { hashString } from '../../frontend/src/utils/avatar';
import {
  callDatabase, callServer, DATA_ADDRESSES, hasLocalSupabase, isLocal, makeAccount, recording, saveLine, signIn, type Account,
} from './helpers/localAccounts';
import { listen, mentions, type Heard } from './helpers/listener';
import { LOW_SPADES, saveLastSet } from './helpers/savedGame';

/** A recording that a device had in its queue. It has a start only when it played. All times are in milliseconds. */
interface Clip {
  phase: string;
  clip: string;
  length?: number;
  startedAt?: number;
  endedAt?: number;
}

interface Player extends Account {
  context: BrowserContext;
  page: Page;
  heard: Heard[];
  clips: Clip[];
  /** The texts of the refusals that this device showed. */
  captions: string[];
}

type Open = (firstName: string, viewport?: ViewportSize) => Promise<Player>;

const PHONE = { width: 375, height: 812 };
const STOCK = stockReplies.frog.denied;
/** A stock refusal of the frog, who speaks for Ada, and one of somebody else. */
const FROG_CLIP = /^frog\/deny\//;
const OTHER_CLIP = /^(?!frog\/)\w+\/deny\//;
/** Shorter than the reading time, in which a bubble goes away by itself. */
const AT_ONCE = { timeout: 1_000 };

const test = base.extend<{ open: Open }>({
  // An account in a browser of its own.
  open: async ({ browser, request }, use) => {
    const contexts: BrowserContext[] = [];
    const strangers: string[] = [];
    await use(async (firstName, viewport) => {
      const account = await makeAccount(request, firstName);
      const context = await browser.newContext(viewport && { viewport });
      contexts.push(context);
      await context.route(url => !isLocal(url), (route) => {
        strangers.push(route.request().url());
        return route.abort();
      });
      await _alwaysPickLastReply(context);
      await context.routeWebSocket(url => !isLocal(url), (socket) => {
        strangers.push(socket.url());
        return socket.close();
      });
      await signIn(context, account);
      const page = await context.newPage();
      page.on('dialog', dialog => dialog.accept());
      return { ...account, context, page, heard: await listen(page, DATA_ADDRESSES), ...await _watchVoices(page) };
    });
    await Promise.all(contexts.map(context => context.close()));
    expect(strangers).toEqual([]);
  },
});

test.skip(!hasLocalSupabase, 'Needs SAFETY_SUPABASE_URL and SAFETY_SUPABASE_KEY of a local Supabase');
test.use({ actionTimeout: 30_000 });

/** The ID of a move picks the reply. This one picks a custom line, which comes after the stock ones, when there is one. */
const _pickingLast = (moveId: string) => {
  for (let i = 0; ; i++) if (hashString(`${moveId}-${i}`) % (STOCK.length + 1) === STOCK.length) return `${moveId}-${i}`;
};

async function _alwaysPickLastReply(context: BrowserContext) {
  await context.routeWebSocket(/\/ws\/game\//, (page) => {
    page.connectToServer().onMessage(message =>
      page.send(String(message).replace(/(?<="voiceEventId":")[^"]+/g, _pickingLast)));
  });
}

async function _watchVoices(page: Page): Promise<Pick<Player, 'clips' | 'captions'>> {
  const clips: Clip[] = [];
  const captions: string[] = [];
  await page.addInitScript(() => new MutationObserver(() => {
    const text = document.querySelector('[data-testid="denied-speech-bubble-text"]')?.textContent;
    if (text) console.debug(`[caption] ${text}`);
  }).observe(document, { subtree: true, childList: true, characterData: true }));
  page.on('console', (message) => {
    const [, kind, details] = /^\[(caption|table-voice)\] (.*)/.exec(message.text()) ?? [];
    if (kind === 'caption' && captions.at(-1) !== details) captions.push(details);
    if (kind !== 'table-voice') return;
    const { event, phase, clip, at, durationMs } = JSON.parse(details);
    if (event === 'queued') clips.push({ phase, clip });
    const latest = clips.findLast(other => other.clip === clip)!;
    if (event === 'scheduled') Object.assign(latest, { length: durationMs, startedAt: Date.parse(at) });
    if (event === 'ended') latest.endedAt = Date.parse(at);
  });
  return { clips, captions };
}

const _repliesOf = ({ clips }: Player) => clips.filter(({ phase, startedAt }) => phase !== 'ask' && startedAt).map(({ clip }) => clip);

/** A word that only this test can have written. */
const _marker = (what: string) => `${what} ${randomBytes(6).toString('hex')}`;

async function _expectNoSidewaysScroll(page: Page) {
  const tooWide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('dialog[open]')]
    .map(element => element.scrollWidth - element.clientWidth));
  expect(Math.max(...tooWide)).toBeLessThanOrEqual(0);
}

const SET_OF: Map<string, string> = buildCardToHalfSuitMap('remove_7s');
const SETS: Map<string, string[]> = buildHalfSuitMap('remove_7s');

async function _handOf(page: Page): Promise<string[]> {
  return page.getByTestId('card-hand').locator('[data-testid^="card-wrapper-"]')
    .evaluateAll(cards => cards.map(card => card.getAttribute('data-testid')!.replace('card-wrapper-', '')));
}

/** Asks for a card that neither of the two has. The answer is no, and the one who was asked has the next turn. */
async function _askInVain({ page }: Player, target: Player) {
  await expect(page.getByTestId('ask-prompt')).toBeVisible({ timeout: 60_000 });
  const hand = await _handOf(page);
  const held = [...hand, ...await _handOf(target.page)];
  const card = hand.flatMap(own => SETS.get(SET_OF.get(own)!)!).find(other => !held.includes(other))!;
  await page.locator(`[data-half-suit="${SET_OF.get(card)}"]`).click();
  await page.getByTestId(`inline-ask-card-${card}`).click();
  await page.locator(`[data-testid="game-player-seat"][data-player-id="${target.id}"]`).click();
}

const _reply = ({ page }: Player) => page.getByTestId('denied-speech-bubble-text');

const _region = (page: Page, name: string) => page.getByRole('region', { name });

async function _openDesk({ page }: Player) {
  await page.goto('/moderation');
  await expect(page.getByRole('heading', { name: 'Player reports' })).toBeVisible({ timeout: 30_000 });
}

const _rowOf = ({ page }: Player, name: string) =>
  page.getByRole('listitem').filter({ has: page.getByRole('button', { name, exact: true }) });

async function _openCase({ page }: Player, name: string) {
  await page.getByRole('button', { name, exact: true }).click();
  await expect(_region(page, 'In force now')).toBeVisible();
}

/** Answers the question before an action. The caller sends it. */
async function _fillIn({ page }: Player, note: string, days?: string) {
  const question = page.getByRole('dialog');
  if (days) await question.getByRole('radio', { name: days }).check();
  await question.getByLabel('Note for the log. Only moderators see it.').fill(note);
  await _expectNoSidewaysScroll(page);
  return question.locator('button[type="submit"]');
}

async function _act(mod: Player, open: Locator, note: string, saved: string, days?: string) {
  await open.click();
  await (await _fillIn(mod, note, days)).click();
  await expect(mod.page.getByRole('status').filter({ hasText: saved })).toBeVisible({ timeout: 30_000 });
  await expect(mod.page.getByText('Not confirmed yet')).toHaveCount(0);
}

const _back = ({ page }: Player) => page.getByRole('button', { name: 'Back to the list' }).click();

/** Opens the case of someone who is not in the list. */
async function _findCase(mod: Player, { id }: Account, name: string) {
  await mod.page.getByLabel('Exact name or player ID').fill(id);
  await mod.page.getByRole('button', { name: 'Search' }).click();
  await expect(mod.page.getByText('1 player found.')).toBeVisible();
  await _openCase(mod, name);
}

async function _makeModerator(request: APIRequestContext, { id }: Account) {
  await callDatabase(request, 'POST', '/rest/v1/moderators', { user_id: id });
}

const _logOf = (request: APIRequestContext, { id }: Account): Promise<{ action: string; note: string }[]> =>
  callDatabase(request, 'GET', `/rest/v1/moderator_log?select=action,note&player_id=eq.${id}&order=created_at`);

/** Returns the path of the lobby. */
async function _hostRoom({ page }: Player): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: /Play now!/ }).click();
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  await expect(page.getByTestId('start-game-btn')).toBeEnabled({ timeout: 30_000 });
  return new URL(page.url()).pathname;
}

async function _openPlayers(page: Page) {
  await page.getByTestId('game-menu-toggle').click();
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  return page.getByRole('dialog', { name: 'Players' });
}

const _dataOf = (heard: Heard[]) => heard.filter(({ from }) => /^\/(api|auth|rest|ws)\//.test(from));

/**
 * The servers sent none of these texts to the players, and no data with a word of a report or a moderator. The moderator got all of them.
 * This is about what the servers send, not what the screen shows. It misses data that points to a player without these words.
 */
async function _expectNoSign(players: Heard[][], mod: Player, signs: string[]) {
  for (const heard of players) {
    expect(await mentions(heard, [...signs, mod.id])).toEqual([]);
    expect(await mentions(_dataOf(heard), ['report', 'moderat'])).toEqual([]);
  }
  for (const sign of signs) expect(await mentions(mod.heard, [sign]), sign).not.toEqual([]);
}

/** Ada, who has a custom line, and Ben in a new game in which he has the turn, and a moderator with the page open. */
async function _startGame(open: Open, request: APIRequestContext, seconds: number) {
  const [ada, ben, mod] = [await open('Ada'), await open('Ben'), await open('Mia', PHONE)];
  await _makeModerator(request, mod);
  const line = await saveLine(request, ada, 'Not on my watch, friend', seconds);
  await _openDesk(mod);

  const lobby = await _hostRoom(ben);
  await ada.page.goto(lobby);
  await expect(ben.page.getByTestId('lobby-player-count')).toHaveText(/^2\/6/);
  await ben.page.getByTestId('start-game-btn').click();
  for (const { page } of [ada, ben]) await expect(page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => mentions(ben.heard, [line.lineId]), { timeout: 15_000 }).not.toEqual([]);
  return { ada, ben, mod, line };
}

/** The same, right after Ben asked Ada in vain and she said her custom line. */
async function _hearLine(open: Open, request: APIRequestContext, seconds: number) {
  const table = await _startGame(open, request, seconds);
  await _askInVain(table.ben, table.ada);
  for (const player of [table.ada, table.ben]) {
    await expect(_reply(player)).toHaveText(table.line.text, { timeout: 15_000 });
    await expect.poll(() => _repliesOf(player)).toEqual([table.line.audioUrl]);
  }
  return table;
}

/** Plays the next move, in which Ben refuses. Until then both devices played and showed these replies and no other. */
async function _expectBefore(ada: Player, ben: Player, clips: string[], captions: string[]) {
  await _askInVain(ada, ben);
  for (const player of [ada, ben]) {
    await expect.poll(() => _repliesOf(player), { timeout: 15_000 }).toEqual([...clips, expect.stringMatching(OTHER_CLIP)]);
    // The bubble can come a moment after the sound.
    await expect.poll(() => player.captions).toEqual([...captions, expect.any(String)]);
  }
}

/** Opens the question before Ada's line is removed. The caller sends it. */
async function _prepareRemoval(mod: Player, ada: Player, text: string) {
  await _findCase(mod, ada, ada.name);
  await _region(mod.page, 'Custom lines').getByRole('button', { name: `Remove line ${text}` }).click();
  return _fillIn(mod, 'Not here');
}

test('a reported line is removed, and nobody hears it again', async ({ open, request }) => {
  test.setTimeout(240_000);
  const { ada, ben, mod, line } = await _hearLine(open, request, 3);

  const [note, reason] = [_marker('He says it every time'), _marker('Mean to a new player')];
  const players = await _openPlayers(ben.page);
  await players.getByRole('button', { name: `Report this line from ${ada.name}` }).click();
  const form = ben.page.getByRole('dialog', { name: `Report ${ada.name}` });
  await expect(form.getByRole('group', { name: 'Which line?' }).getByRole('radio', { name: line.text })).toBeChecked();
  await form.getByRole('radio', { name: 'Harassment' }).check();
  await form.getByLabel(/^Note/).fill(note);
  await form.getByRole('button', { name: 'Send report' }).click();
  const sent = ben.page.getByRole('dialog', { name: 'Report sent' });
  await expect(sent.getByText(`We won't tell ${ada.name}.`)).toBeVisible();

  await mod.page.getByRole('button', { name: 'Refresh' }).click();
  const row = _rowOf(mod, ada.name);
  await expect(row).toContainText('1 report, oldest just now');
  await expect(row).toContainText('Custom line: Harassment');
  await _expectNoSidewaysScroll(mod.page);
  await _openCase(mod, ada.name);
  const reports = _region(mod.page, 'Open reports');
  await expect(reports).toContainText(note);
  await expect(reports).toContainText(`Reported by ${ben.name} (account)`);
  await reports.getByRole('button', { name: `Play ${line.text}` }).click();
  await expect(reports.getByRole('button', { name: `Stop ${line.text}` })).toBeVisible();
  await _expectNoSidewaysScroll(mod.page);
  await _act(mod, reports.getByRole('button', { name: `Remove line ${line.text}` }), reason, `Saved for ${ada.name}: Line removed.`);

  const removedAt = [ada, ben].map(({ heard }) => heard.length);
  await expect(reports).toContainText('No open reports.');
  const lines = _region(mod.page, 'Custom lines');
  await expect(lines).toContainText('Removed, said when refusing a card');
  await expect(lines.getByRole('button')).toHaveCount(0);
  await expect(_region(mod.page, 'Earlier actions')).toContainText(reason);
  await expect(_region(mod.page, 'Earlier actions')).toContainText('Closed reports (1)');
  await _back(mod);
  await expect(mod.page.getByRole('button', { name: 'Refresh' })).toBeVisible();
  await expect(row).toHaveCount(0);
  expect((await request.get(line.audioUrl)).ok()).toBe(false);

  await sent.getByRole('button', { name: 'Done' }).click();
  await players.getByRole('button', { name: 'Close' }).click();
  await _expectBefore(ada, ben, [line.audioUrl], [line.text]);
  await _askInVain(ben, ada);
  // Ada has no custom line now, so the asker, the player asked and the card pick one of the stock lines.
  for (const player of [ada, ben]) {
    await expect.poll(() => _repliesOf(player), { timeout: 15_000 })
      .toEqual([line.audioUrl, expect.stringMatching(OTHER_CLIP), expect.stringMatching(FROG_CLIP)]);
    await expect.poll(() => player.captions).toHaveLength(3);
    expect(STOCK).toContain(player.captions[2]);
  }

  const settings = await ada.context.newPage();
  const inSettings = await listen(settings, DATA_ADDRESSES);
  await settings.goto('/settings');
  await settings.getByText('Custom taunts', { exact: true }).click();
  await expect(settings.getByText('This line was removed. You can write a new one.')).toBeVisible();

  await ben.page.reload();
  await expect(ben.page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  await expect((await _openPlayers(ben.page)).getByRole('listitem', { name: ada.name })).toBeVisible();
  for (const [i, { heard }] of [ada, ben].entries()) expect(await mentions(heard, [line.lineId, line.text], removedAt[i])).toEqual([]);
  expect(await mentions(inSettings, [line.lineId, line.text])).toEqual([]);

  const [report, ...others] = await callDatabase(request, 'GET', `/rest/v1/player_reports?reported_id=eq.${ada.id}`);
  expect(others).toEqual([]);
  expect(report).toMatchObject({ kind: 'line', reason: 'harassment', note, reporter_id: ben.id, status: 'actioned' });
  await _expectNoSign([ada.heard, inSettings, ben.heard], mod, [note, reason, report.id, mod.name]);
});

test('a removed line stops while it plays, and nothing replaces it', async ({ open, request }) => {
  test.setTimeout(240_000);
  // Long enough to be still playing when it is removed.
  const { ada, ben, mod, line } = await _hearLine(open, request, 18);
  const send = await _prepareRemoval(mod, ada, line.text);
  const sentAt = Date.now();
  await send.click();
  for (const player of [ada, ben]) {
    const said = player.clips.find(({ clip }) => clip === line.audioUrl)!;
    await expect.poll(() => said.endedAt, AT_ONCE).toBeDefined();
    await expect(_reply(player)).toHaveCount(0, AT_ONCE);
    expect(said.endedAt).toBeGreaterThan(sentAt);
    expect(said.endedAt! - said.startedAt!).toBeLessThan(said.length!);
  }
  await expect(mod.page.getByRole('status').filter({ hasText: 'Line removed.' })).toBeVisible();
  await _expectBefore(ada, ben, [line.audioUrl], [line.text]);
});

test('a line that is removed during the question is never said', async ({ open, request }) => {
  test.setTimeout(240_000);
  const { ada, ben, mod, line } = await _startGame(open, request, 3);
  // The reply waits behind the question, which takes long enough here to remove the line meanwhile.
  for (const { page } of [ada, ben]) {
    await page.route(/\/sounds\/table\/en\/\w+\/ask/, route => route.fulfill({ contentType: 'audio/wav', body: recording(10) }), { times: 1 });
  }
  const send = await _prepareRemoval(mod, ada, line.text);
  await _askInVain(ben, ada);
  for (const { clips } of [ada, ben]) {
    await expect.poll(() => clips, { timeout: 15_000 }).toEqual([
      { phase: 'ask', clip: expect.any(String), length: 10_000, startedAt: expect.any(Number) }, { phase: 'denied', clip: line.audioUrl },
    ]);
  }
  await send.click();
  await expect(mod.page.getByRole('status').filter({ hasText: 'Line removed.' })).toBeVisible();
  const questions = [ada, ben].map(({ clips }) => clips[0]);
  for (const question of questions) expect(question.endedAt).toBeUndefined();
  for (const question of questions) {
    await expect.poll(() => question.endedAt, { timeout: 15_000 }).toBeDefined();
    expect(question.endedAt! - question.startedAt!).toBeGreaterThanOrEqual(question.length!);
  }
  await _expectBefore(ada, ben, [], []);
});

test('a suspended player loses the seat to a bot and can join again after a lift', async ({ open, request }) => {
  test.setTimeout(240_000);
  const [ben, ada, mod] = [await open('Ben'), await open('Ada'), await open('Mia', PHONE)];
  await _makeModerator(request, mod);
  const [reason, liftReason] = [_marker('Threats in voice'), _marker('They wrote to us')];

  // A bot on Ada's side has the card that Ben asks for. So the answer is no, and then her bot has only Ben to ask.
  const [first, ...others] = LOW_SPADES;
  const lastCard = others.pop()!;
  const roomCode = await saveLastSet(
    [ben, ada].map(({ id, name }) => ({ id, name, isGuest: false, isAdult: true })), [[first], others, [], [lastCard]],
    { host_user_id: ben.id }, (path, data) => callDatabase(request, 'POST', `/rest/v1/${path}`, data),
  );
  for (const { page } of [ada, ben]) {
    await page.goto(`/game/${roomCode}`);
    await expect(page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  }
  const seat = ben.page.locator('[data-testid="game-player-seat"][data-seat-index="1"]');
  await expect(seat.getByTestId('player-display-name')).toHaveText(ada.name);

  await _openDesk(mod);
  await _findCase(mod, ada, ada.name);
  await _act(mod, _region(mod.page, 'What to do').getByRole('button', { name: 'Suspend' }), reason, `Saved for ${ada.name}: Suspended for 7 days.`, '7 days');
  await expect(_region(mod.page, 'In force now')).toContainText('Suspended until');
  await expect(ada.page.getByTestId('safety-stop-view')).toBeVisible();
  const notice = ada.page.getByRole('dialog', { name: "You can't join rooms right now" });
  await expect(notice).toContainText(/This lasts until .+\./);
  await expect(notice).toContainText('If you think this is a mistake, write to literati.support@gmail.com. We answer within 7 days.');

  await expect(seat).toHaveAccessibleName(`${ada.name} (bot)`);
  await ben.page.getByTestId('card-hand').locator('[data-half-suit="low_s"]').click();
  await ben.page.getByTestId(`inline-ask-card-${lastCard}`).click();
  await seat.click();
  // The bot asks Ben for his only card and then has the whole set on its side.
  await expect(ben.page.getByTestId('game-completed-view')).toBeVisible({ timeout: 60_000 });
  for (const move of ['askerId', 'declarerId']) expect(await mentions(ben.heard, [`"${move}":"${ada.id}"`]), move).not.toEqual([]);
  // The first finished game brings a gift, which lies over the rest.
  await ben.page.getByRole('dialog', { name: 'A deck for your table' }).getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => callDatabase(request, 'GET', `/rest/v1/rooms?select=status&code=eq.${roomCode}`)).toEqual([{ status: 'completed' }]);

  const lobby = await _hostRoom(ben);
  const beforeLobby = ada.heard.length;
  await ada.page.goto(lobby);
  await expect(ada.page.getByTestId('safety-stop')).toBeVisible({ timeout: 30_000 });
  await expect(notice).toBeVisible();
  expect(await mentions(ada.heard, ['"code":"suspended"'], beforeLobby)).not.toEqual([]);
  await expect(ben.page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);

  await _act(mod, _region(mod.page, 'In force now').getByRole('button', { name: /^Lift/ }), liftReason, `Saved for ${ada.name}: Restriction lifted.`);
  await expect(_region(mod.page, 'In force now')).toContainText('Nothing.');
  await expect(_region(mod.page, 'Earlier actions')).toContainText(liftReason);
  await ada.page.reload();
  await expect(ada.page.getByTestId('lobby-player-count')).toHaveText(/^2\/6/, { timeout: 30_000 });

  await _expectNoSign([ada.heard, ben.heard], mod, [reason, liftReason, mod.name]);
  expect(await mentions(_dataOf(ben.heard), ['suspend'])).toEqual([]);
});

test('the review page keeps up with what others do and with a lost answer', async ({ open, request }) => {
  test.setTimeout(240_000);
  const [ben, cam, mod] = [await open('Ben'), await open('Cam'), await open('Mia', PHONE)];
  await _makeModerator(request, mod);
  const lobby = await _hostRoom(ben);
  await cam.page.goto(lobby);
  await expect(ben.page.getByTestId('lobby-player-count')).toHaveText(/^2\/6/);
  const notes = [_marker('That name'), _marker('He shouts'), _marker('He left')];
  for (const [i, [kind, reason]] of [['name', 'hate'], ['voice', 'harassment'], ['other', 'other']].entries()) {
    const sent = await callServer(request, 'POST', '/api/safety/reports', ben, {
      playerId: cam.id, roomCode: lobby.split('/').pop(), kind, reason, note: notes[i],
    });
    expect(sent.status(), await sent.text()).toBe(201);
  }
  const reports = await callDatabase(request, 'GET', `/rest/v1/player_reports?select=id,kind&reported_id=eq.${cam.id}`);
  const idOf = (kind: string) => reports.find((report: { kind: string }) => report.kind === kind).id;

  const visitor = await ben.context.newPage();
  const inVisitor = await listen(visitor, DATA_ADDRESSES);
  await visitor.goto('/no-such-page');
  const title = await visitor.getByRole('heading').textContent();
  const whole = await visitor.locator('main').innerText();
  await visitor.goto('/moderation');
  await expect(visitor.getByRole('heading', { name: title! })).toBeVisible({ timeout: 30_000 });
  expect(await visitor.locator('main').innerText()).toBe(whole);
  const unknown = await callServer(request, 'GET', '/api/no-such-address', ben);
  for (const account of [ben, undefined]) {
    const refused = await callServer(request, 'GET', '/api/moderation/queue', account);
    expect([refused.status(), await refused.text()]).toEqual([unknown.status(), await unknown.text()]);
  }

  await _openDesk(mod);
  const row = _rowOf(mod, cam.name);
  await expect(row).toContainText('3 reports');
  await _openCase(mod, cam.name);
  const [openReports, whatToDo, inForce, earlier] = ['Open reports', 'What to do', 'In force now', 'Earlier actions'].map(name => _region(mod.page, name));
  await expect(openReports.getByRole('heading', { level: 4 })).toHaveCount(3);
  await _expectNoSidewaysScroll(mod.page);

  const late = _marker('Nothing wrong here');
  const reasons = ['Hateful name', 'Shouts at people', 'Not needed', 'Spoke with them', 'Asked by mail'].map(_marker);
  await whatToDo.getByRole('button', { name: 'Dismiss' }).click();
  const send = await _fillIn(mod, late);
  // One of the reports is closed from somewhere else in the meantime.
  const closed = await callServer(request, 'POST', '/api/moderation/actions', mod, {
    playerId: cam.id, action: 'dismiss', reportIds: [idOf('other')], note: 'Closed by hand',
  });
  expect(closed.ok()).toBe(true);
  await expect(send).toHaveText('Dismiss 3 reports');
  await send.click();
  await expect(mod.page.getByRole('alert').filter({ hasText: 'Someone already closed this report.' }))
    .toHaveText('Someone already closed this report. This try saved nothing, and your note is kept.');
  await _expectNoSidewaysScroll(mod.page);
  await expect(openReports.getByRole('heading', { level: 4 })).toHaveCount(2);
  expect(await _logOf(request, cam)).toMatchObject([{ action: 'dismiss', note: 'Closed by hand' }]);
  await whatToDo.getByRole('button', { name: 'Dismiss' }).click();
  const question = mod.page.getByRole('dialog');
  await expect(question.getByLabel(/^Note for the log/)).toHaveValue(late);
  await question.getByRole('checkbox', { name: /^Name/ }).uncheck();
  await question.getByRole('button', { name: 'Dismiss 1 report' }).click();
  await expect(mod.page.getByRole('status').filter({ hasText: `Saved for ${cam.name}: Reports dismissed.` })).toBeVisible();
  await expect(openReports.getByRole('heading', { level: 4 })).toHaveText(['Name: Hate']);
  await expect(earlier).toContainText('Closed reports (2)');
  await _back(mod);
  await expect(row).toContainText('1 report,');
  await _openCase(mod, cam.name);

  await _act(mod, _region(mod.page, 'Name').getByRole('button', { name: 'Remove name' }), reasons[0], ': Name removed.');
  const made = generatedName(cam.id);
  await expect(_region(mod.page, 'Name')).toContainText(`Now: ${made}`);
  await expect(inForce).toContainText('Name removed');
  await expect(openReports).toContainText('No open reports.');
  await expect(ben.page.getByRole('button', { name: `More about ${made}` })).toBeVisible();
  await expect(ben.page.getByText(cam.name)).toHaveCount(0);
  await _back(mod);
  await expect(mod.page.getByRole('button', { name: 'Refresh' })).toBeVisible();
  await expect(mod.page.getByRole('button', { name: made })).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await _findCase(mod, cam, made);

  // The server gets the action, but its answer is lost, and so is the case that the page loads after that.
  await mod.page.route('**/api/moderation/actions', async (route) => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await mod.page.route('**/api/moderation/case', route => route.abort(), { times: 1 });
  await whatToDo.getByRole('button', { name: 'Voice off' }).click();
  await (await _fillIn(mod, reasons[1], '1 day')).click();
  await expect(question.getByRole('alert')).toContainText('No answer came. It may have been saved');
  await expect(question.getByRole('alert')).toContainText('What you see may be out of date. Load the case before you send this.');
  await _expectNoSidewaysScroll(mod.page);
  await question.getByRole('button', { name: 'Load the case again' }).click();
  await expect(question.getByRole('alert')).toContainText('Not on this page when you opened this question: Voice off until');
  await expect(question.getByRole('button', { name: 'Voice off again' })).toBeVisible();
  await _expectNoSidewaysScroll(mod.page);
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(inForce).toContainText('Voice off until');
  await expect(earlier).toContainText(reasons[1]);
  expect((await _logOf(request, cam)).filter(({ action }) => action === 'voice_off')).toHaveLength(1);

  await _act(mod, whatToDo.getByRole('button', { name: 'Lines off' }), reasons[2], `Saved for ${made}: Custom lines off until someone lifts it.`, 'Until lifted');
  await expect(inForce).toContainText('Custom lines off until someone lifts it');
  await _act(mod, inForce.getByRole('listitem').filter({ hasText: 'Voice off' }).getByRole('button', { name: /^Lift/ }), reasons[3], `Saved for ${made}: Restriction lifted.`);
  await expect(inForce).not.toContainText('Voice off');
  await expect(inForce).toContainText('Custom lines off');
  await _expectNoSidewaysScroll(mod.page);

  const home = await cam.context.newPage();
  const inHome = await listen(home, DATA_ADDRESSES);
  await home.goto('/');
  await expect(home.getByLabel('Your public nickname')).toHaveValue(made);
  await _act(mod, whatToDo.getByRole('button', { name: 'Clear age answer' }), reasons[4], `Saved for ${made}: Age answer cleared.`);
  await expect(mod.page.getByText('Account, no age answer yet')).toBeVisible();
  const ageQuestion = cam.page.getByRole('dialog', { name: 'Before you play' });
  await ageQuestion.getByLabel('How old are you?').fill('30');
  await ageQuestion.getByRole('button', { name: 'I agree' }).click();
  await expect.poll(() => callDatabase(request, 'GET', `/rest/v1/user_profiles?select=age_group&id=eq.${cam.id}`)).toEqual([{ age_group: 'adult' }]);
  await expect(ageQuestion).toHaveCount(0);
  await _back(mod);
  // Only the search from before still finds them. The list of open reports would show how many there are.
  await expect(_rowOf(mod, made)).not.toContainText('report');
  await _expectNoSign([cam.heard, inHome, ben.heard, inVisitor], mod, [...notes, late, ...reasons, ...reports.map(({ id }: { id: string }) => id), mod.name]);
});

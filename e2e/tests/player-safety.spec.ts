import { expect, test as base, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { generatedName } from '../../backend/src/safety/names';
import { BACKEND_URL, STANDIN_URL } from '../soak/lib/limits';
import { listen, mentions, type Heard } from './helpers/listener';
import { seedAnswer } from './helpers/safety';
import { LOW_SPADES, saveLastSet } from './helpers/savedGame';

interface Player {
  page: Page;
  name: string;
  heard: Heard[];
}

const APP_MADE_NAME = /^[A-Z][a-z]+ [A-Z][a-z]+ \d\d$/;

const test = base.extend<{ open: (name?: string) => Promise<Player> }>({
  // A player in a browser of their own. An adult brings a name. Without one it is a teen, who has not answered yet.
  open: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (name) => {
      const context = await browser.newContext();
      contexts.push(context);
      if (name) await seedAnswer(context);
      const page = await context.newPage();
      // Home asks this way before it gives up a seat.
      page.on('dialog', dialog => dialog.accept());
      return { page, name: name ?? '', heard: await listen(page, [`${BACKEND_URL}/api/`]) };
    });
    await Promise.all(contexts.map(context => context.close()));
  },
});

test.use({ actionTimeout: 30_000 });

// What the stand-in could not serve before these tests, or null when another database is in use.
let atStart: unknown;

async function _standinReport(request: APIRequestContext) {
  const response = await request.get(`${STANDIN_URL}/__standin/report`).catch(() => null);
  return response?.ok() ? response.json() : null;
}

test.beforeAll(async ({ request }) => { atStart = await _standinReport(request); });

test.afterEach(async ({ request }) => {
  expect(await _standinReport(request), 'what the stand-in could not serve').toEqual(atStart);
});

/** The ID the server gave this guest. The page can go on before that answer is there. */
async function _idOf({ heard }: Player): Promise<string> {
  let id = '';
  await expect(async () => {
    const answer = heard.findLast(({ from }) => from === '/api/auth/guest')!;
    id = JSON.parse((await answer.text)!).session.sessionId;
  }).toPass({ timeout: 30_000 });
  return id;
}

/** A teen gives their age and takes the name on offer. The age is the only field. */
async function _answerAsTeen(teen: Player) {
  const { page } = teen;
  const question = page.getByRole('dialog', { name: 'Before you play' });
  await question.getByLabel('How old are you?').fill('15');
  await expect(question.getByRole('textbox')).toHaveCount(1);
  await question.getByRole('button', { name: 'I agree' }).click();
  await expect(page.getByRole('button', { name: 'Use this name' })).toBeEnabled();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(0);
  teen.name = (await page.getByText(APP_MADE_NAME).textContent())!;
  await page.getByRole('button', { name: 'Use this name' }).click();
}

/** Chooses Play on Home and says who they are. The room picker is open afterwards. */
async function _introduce(player: Player): Promise<string> {
  const { page, name } = player;
  await page.goto('/');
  await page.getByRole('button', { name: /Play now!/ }).click();
  if (name) {
    await page.getByPlaceholder('e.g. CardShark99').fill(name);
    await page.getByRole('button', { name: 'Continue as Guest' }).click();
  } else await _answerAsTeen(player);
  await expect(page.getByRole('dialog', { name: 'Create Private Room' })).toBeVisible();
  return _idOf(player);
}

async function _createRoom({ page }: Player): Promise<string> {
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  await expect(page.getByTestId('start-game-btn')).toBeEnabled({ timeout: 30_000 });
  return new URL(page.url()).pathname.split('/').pop()!;
}

/** Opens an invite link, where a new player says who they are. */
async function _join(player: Player, code: string): Promise<string> {
  const { page, name } = player;
  await page.goto(`/room/${code}`);
  const join = page.getByRole('button', { name: 'Join room' });
  await expect(join).toBeVisible();
  if (name) await page.getByLabel('Your name').fill(name);
  else await expect(page.getByRole('textbox')).toHaveCount(0);
  await join.click();
  if (!name) await _answerAsTeen(player);
  await expect(page.getByTestId('lobby-player-count')).toBeAttached({ timeout: 30_000 });
  return _idOf(player);
}

const _menuOf = (page: Page, name: string) => page.getByRole('button', { name: `More about ${name}`, exact: true });

/** Returns the number of the message that tells this device of the block. The new names come right after it. */
async function _block({ page, heard }: Player, dialog: Locator, name: string): Promise<number> {
  const before = heard.length;
  await dialog.getByRole('button', { name: `Block ${name}`, exact: true }).click();
  await page.getByRole('alertdialog', { name: `Block ${name}?` }).getByRole('button', { name: 'Block', exact: true }).click();
  let blockedAt = -1;
  await expect.poll(async () => {
    const told = await Promise.all(heard.map(async ({ from, text }) => from.startsWith('/ws/') && (await text)!.includes('"blocked_players"')));
    return blockedAt = told.indexOf(true, before);
  }).toBeGreaterThan(-1);
  return blockedAt;
}

async function _blockInLobby(player: Player, id: string, name: string): Promise<number> {
  const menu = player.page.getByRole('dialog');
  await _menuOf(player.page, name).click();
  const blockedAt = await _block(player, menu, name);
  await expect(menu.getByRole('button', { name: `Unblock ${generatedName(id)}` })).toBeVisible();
  await menu.getByRole('button', { name: 'Close' }).click();
  return blockedAt;
}

async function _openPlayers({ page }: Player) {
  await page.getByTestId('game-menu-toggle').click();
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  return page.getByRole('dialog', { name: 'Players' });
}

const _seatName = ({ page }: Player, id: string) =>
  page.locator(`[data-testid="game-player-seat"][data-player-id="${id}"]`).getByTestId('player-display-name');

test('a block hides the name in the lobby, in the game and in the next room', async ({ open, request }) => {
  test.setTimeout(240_000);
  const [ana, bea, teen] = [await open('Ana Typed'), await open('Bea Typed'), await open()];
  const anaId = await _introduce(ana);
  const code = await _createRoom(ana);
  const beaId = await _join(bea, code);
  const teenId = await _join(teen, code);
  const [anaMade, beaMade] = [generatedName(anaId), generatedName(beaId)];

  await expect(ana.page.getByTestId('lobby-player-count')).toHaveText(/^3\/6/);
  await expect(_menuOf(ana.page, 'Bea Typed')).toBeVisible();
  await expect(_menuOf(ana.page, teen.name)).toBeVisible();
  await expect(_menuOf(bea.page, 'Ana Typed')).toBeVisible();
  await expect(_menuOf(teen.page, anaMade)).toBeVisible();
  await expect(_menuOf(teen.page, beaMade)).toBeVisible();

  let blockedAt = await _blockInLobby(ana, beaId, 'Bea Typed');
  await expect(_menuOf(ana.page, beaMade)).toBeVisible();

  await ana.page.getByTestId('start-game-btn').click();
  for (const { page } of [ana, bea, teen]) await expect(page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  await expect(_seatName(ana, beaId)).toHaveText(beaMade);
  await expect(_seatName(bea, anaId)).toHaveText('Ana Typed');
  await expect(_seatName(teen, anaId)).toHaveText(anaMade);
  await expect(_seatName(teen, beaId)).toHaveText(beaMade);

  await ana.page.reload();
  await expect(_seatName(ana, beaId)).toHaveText(beaMade);
  await expect(_seatName(ana, teenId)).toHaveText(teen.name);
  let players = await _openPlayers(ana);
  await expect(players.getByRole('listitem', { name: beaMade }).getByText('Blocked', { exact: true })).toBeVisible();
  expect(await mentions(ana.heard, ['Bea Typed'], blockedAt)).toEqual([]);

  await players.getByRole('button', { name: `Unblock ${beaMade}` }).click();
  await expect(players.getByRole('listitem', { name: 'Bea Typed' })).toBeVisible();
  await expect(players.getByText('Blocked', { exact: true })).toHaveCount(0);

  await players.getByRole('button', { name: 'Report Bea Typed' }).click();
  const report = ana.page.getByRole('dialog', { name: 'Report Bea Typed' });
  await report.getByRole('radio', { name: 'Their name' }).check();
  await report.getByRole('radio', { name: 'Personal information' }).check();
  await report.getByRole('button', { name: 'Send report' }).click();
  const sent = ana.page.getByRole('dialog', { name: 'Report sent' });
  await expect(sent.getByText("We won't tell Bea Typed.")).toBeVisible();
  if (atStart) {
    const saved = await request.get(`${STANDIN_URL}/rest/v1/player_reports?select=kind,reason,reported_id&reporter_id=eq.${anaId}`);
    expect(await saved.json()).toEqual([{ kind: 'name', reason: 'personal_info', reported_id: beaId }]);
  }
  blockedAt = await _block(ana, sent, 'Bea Typed');
  await expect(_seatName(ana, beaId)).toHaveText(beaMade);

  // Bea leaves, takes another name and hosts the next room.
  await bea.page.goto('/');
  await bea.page.getByRole('button', { name: 'Profile' }).click();
  await bea.page.getByRole('button', { name: 'Change display name' }).click();
  await bea.page.getByPlaceholder('e.g. CardShark99').fill('Renamed Typed');
  await bea.page.getByRole('button', { name: 'Continue as Guest' }).click();
  await bea.page.getByRole('button', { name: /Play now!/ }).click();
  const nextCode = await _createRoom(bea);

  for (const { page } of [ana, teen]) {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Join by code' }).fill(nextCode);
    await page.getByRole('button', { name: 'Join room' }).click();
    await expect(_menuOf(page, beaMade)).toBeVisible({ timeout: 30_000 });
  }
  await _menuOf(ana.page, beaMade).click();
  await expect(ana.page.getByRole('button', { name: `Unblock ${beaMade}` })).toBeVisible();
  await expect(_menuOf(bea.page, 'Ana Typed')).toBeVisible();

  expect(await mentions(ana.heard, ['Bea Typed', 'Renamed Typed'], blockedAt)).toEqual([]);
  expect(await mentions(teen.heard, ['Ana Typed', 'Bea Typed', 'Renamed Typed'])).toEqual([]);
  // Only Ana hears of the block, and Bea's device shows that these messages do carry typed names.
  expect(await mentions(ana.heard, ['blocked_players'])).not.toEqual([]);
  expect(await mentions(bea.heard, ['blocked_players'])).toEqual([]);
  expect(await mentions(bea.heard, ['Ana Typed'])).not.toEqual([]);
});

test('a blocked player can become the host and remove the one who blocked them', async ({ open }) => {
  const [ana, bea, teen] = [await open('Ana Typed'), await open('Bea Typed'), await open()];
  const anaId = await _introduce(ana);
  const code = await _createRoom(ana);
  const beaId = await _join(bea, code);
  await _join(teen, code);
  const [anaMade, beaMade] = [generatedName(anaId), generatedName(beaId)];
  const blockedAt = await _blockInLobby(ana, beaId, 'Bea Typed');
  await expect(_menuOf(teen.page, anaMade)).toBeVisible();

  await ana.page.getByRole('button', { name: `Make ${beaMade} the host` }).click();
  await expect(bea.page.getByTestId('host-changed-banner')).toContainText('You are now the host.');
  await expect(ana.page.getByTestId('host-changed-banner')).toContainText(`${beaMade} is now the host.`);
  await expect(teen.page.getByTestId('host-changed-banner')).toContainText(`${beaMade} is now the host.`);
  await expect(bea.page.getByTestId('start-game-btn')).toBeEnabled();
  await expect(ana.page.getByTestId('start-game-btn')).toHaveCount(0);

  await bea.page.getByRole('button', { name: 'Kick Ana Typed' }).click();
  await bea.page.getByRole('alertdialog', { name: 'Kick Ana Typed?' }).getByRole('button', { name: 'Kick' }).click();
  await expect(ana.page.getByTestId('kicked-notice')).toBeVisible();
  await expect(bea.page.getByTestId('lobby-player-count')).toHaveText(/^2\/6/);
  await expect(_menuOf(teen.page, anaMade)).toHaveCount(0);
  expect(await mentions(ana.heard, ['Bea Typed'], blockedAt)).toEqual([]);
  expect(await mentions(teen.heard, ['Ana Typed', 'Bea Typed'])).toEqual([]);
});

test('a host removes a player they blocked under the made name', async ({ open }) => {
  const [ana, bea] = [await open('Ana Typed'), await open('Bea Typed')];
  await _introduce(ana);
  const code = await _createRoom(ana);
  const beaId = await _join(bea, code);
  const blockedAt = await _blockInLobby(ana, beaId, 'Bea Typed');

  const beaMade = generatedName(beaId);
  await ana.page.getByRole('button', { name: `Kick ${beaMade}` }).click();
  await ana.page.getByRole('alertdialog', { name: `Kick ${beaMade}?` }).getByRole('button', { name: 'Kick' }).click();
  await expect(bea.page.getByTestId('kicked-notice')).toBeVisible();
  await expect(ana.page.getByTestId('lobby-player-count')).toHaveText(/^1\/6/);
  expect(await mentions(ana.heard, ['Bea Typed'], blockedAt)).toEqual([]);
});

test('a teen has no field for a name anywhere', async ({ open }) => {
  const [teen, ana] = [await open(), await open('Ana Typed')];
  const { page } = teen;
  const teenId = await _introduce(teen);
  const code = await _createRoom(teen);
  const anaId = await _join(ana, code);
  await expect(_menuOf(page, generatedName(anaId))).toBeVisible();
  await expect(_menuOf(ana.page, teen.name)).toBeVisible();
  // The one field is the room code, which can only be copied.
  await expect(page.getByRole('textbox')).not.toBeEditable();

  await page.getByTestId('start-game-btn').click();
  await expect(_seatName(ana, teenId)).toHaveText(teen.name, { timeout: 30_000 });
  await expect(_seatName(teen, anaId)).toHaveText(generatedName(anaId));
  await expect(page.getByRole('textbox')).toHaveCount(0);
  const players = await _openPlayers(teen);
  await players.getByRole('button', { name: `Report ${generatedName(anaId)}` }).click();
  const report = page.getByRole('dialog', { name: `Report ${generatedName(anaId)}` });
  await expect(report.getByRole('group', { name: 'What is it about?' }).getByRole('radio')).toHaveCount(2);
  await report.getByRole('button', { name: 'Cancel' }).click();

  await page.goto('/');
  await page.getByRole('button', { name: 'Profile' }).click();
  await page.getByRole('button', { name: 'Change display name' }).click();
  await expect(page.getByRole('button', { name: 'Use this name' })).toBeEnabled();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(0);
  expect(await mentions(teen.heard, ['Ana Typed'])).toEqual([]);
});

test('the results keep a blocked name hidden and offer the players', async ({ open, request }) => {
  test.skip(!atStart, 'Needs the stand-in database, because it writes a game into it');
  const [ana, bea, teen] = [await open('Ana Typed'), await open('Bea Typed'), await open()];
  const [beaId, anaId, teenId] = [await _introduce(bea), await _introduce(ana), await _introduce(teen)];
  const [anaMade, beaMade] = [generatedName(anaId), generatedName(beaId)];
  const roomCode = await saveLastSet([
    { id: beaId, name: 'Bea Typed', isGuest: true, isAdult: true },
    { id: anaId, name: 'Ana Typed', isGuest: true, isAdult: true },
    { id: teenId, name: teen.name, isGuest: true, isAdult: false },
  ], [LOW_SPADES], { host_guest_id: beaId }, async (path, data) => {
    expect((await request.post(`${STANDIN_URL}/rest/v1/${path}`, { data })).ok()).toBe(true);
  });
  for (const { page } of [bea, ana, teen]) {
    await page.goto(`/game/${roomCode}`);
    await expect(page.getByTestId('player-hand-area')).toBeVisible({ timeout: 30_000 });
  }
  let players = await _openPlayers(ana);
  const blockedAt = await _block(ana, players, 'Bea Typed');
  await expect(players.getByRole('listitem', { name: beaMade })).toBeVisible();
  await players.getByRole('button', { name: 'Close' }).click();

  await bea.page.getByTestId('toggle-declare').click();
  await bea.page.getByRole('button', { name: 'Low Spades', exact: true }).click();
  await bea.page.getByTestId('inline-declare-confirm').click();
  for (const { page } of [ana, bea, teen]) await expect(page.getByTestId('game-completed-view')).toBeVisible({ timeout: 30_000 });
  await expect(ana.page.getByTestId(`stats-player-name-${beaId}`)).toHaveText(beaMade);
  await expect(bea.page.getByTestId(`stats-player-name-${anaId}`)).toHaveText('Ana Typed');
  await expect(teen.page.getByTestId(`stats-player-name-${beaId}`)).toHaveText(beaMade);
  await expect(teen.page.getByTestId(`stats-player-name-${anaId}`)).toHaveText(anaMade);

  // The first finished game brings a gift, which lies over the rest.
  await ana.page.getByRole('dialog', { name: 'A deck for your table' }).getByRole('button', { name: 'Close' }).click();
  await ana.page.getByRole('button', { name: 'Players', exact: true }).click();
  players = ana.page.getByRole('dialog', { name: 'Players' });
  await expect(players.getByRole('listitem')).toHaveCount(2);
  await expect(players.getByRole('listitem', { name: beaMade }).getByText('Blocked', { exact: true })).toBeVisible();
  expect(await mentions(ana.heard, ['Bea Typed'], blockedAt)).toEqual([]);
  expect(await mentions(teen.heard, ['Ana Typed', 'Bea Typed'])).toEqual([]);
  expect(await mentions(bea.heard, ['Ana Typed'])).not.toEqual([]);

  await players.getByRole('button', { name: `Unblock ${beaMade}` }).click();
  await expect(players.getByRole('listitem', { name: 'Bea Typed' })).toBeVisible();
});

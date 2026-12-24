import type { Session } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import PlayersDialog from '@/components/safety/PlayersDialog';
import TableVoiceControl from '@/components/TableVoiceControl';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider, useSafety } from '@/contexts/SafetyContext';
import { trackEvent } from '@/lib/analytics';
import { saveGuestSession } from '@/lib/guestSession';
import { i18n, type Language } from '@/lib/i18n';
import { saveSafetyAnswer } from '@/lib/safetyAnswer';
import type { GamePlayer } from '@/types/game';

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));

let mockSession: Session | null = null;
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ session: mockSession, loading: false, displayName: null }),
}));

type Reply = { status?: number; body?: unknown };
const calls: { path: string; body: unknown; token: string | undefined }[] = [];
let block: () => Reply | Promise<Reply>;
let unblock: () => Reply | Promise<Reply>;
let lines: () => Reply;
const _blocks = () => calls.filter(call => call.path === '/api/safety/block');
const _later = () => {
  let finish!: (reply: Reply) => void;
  return { reply: new Promise<Reply>(resolve => { finish = resolve; }), finish: (reply: Reply) => finish(reply) };
};

function _player(playerId: string, displayName: string, over: Partial<GamePlayer> = {}): GamePlayer {
  return { playerId, displayName, avatarId: 'avatar-1', teamId: 1, seatIndex: 0, cardCount: 4, isBot: false, isGuest: false, isCurrentTurn: false, ...over };
}
const SAM = '5d2e6f0a-0000-4000-8000-000000000001';
const LINE = { lineId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', text: 'Not a chance', roomCode: 'ABC123' };
const _clip = (lineId: string) => ({ text: 'Not a chance', avatarId: 'avatar-1', audioUrl: `https://clips.test/kim/${lineId}.wav` });
const OTHER_CLIP = _clip('16fd2706-8baf-433b-82eb-8c7fada847da');
const KIM = _player('kim', 'Kim', { customTaunts: { given: [OTHER_CLIP], denied: [_clip(LINE.lineId)] } });
const players = [
  _player('me', 'Ada'), KIM, _player('bot_1_2', 'Clever Fox', { isBot: true }), _player(SAM, 'Sam', { isBot: true }),
];

let safety!: ReturnType<typeof useSafety>;
function Probe() {
  const current = useSafety();
  useLayoutEffect(() => { safety = current; });
  return null;
}
const onClose = jest.fn();
const _view = (list = players, canMute = false, reconnecting = {}) => (
  <GuestProvider><SafetyProvider>
    <Probe />
    <PlayersDialog players={list} myPlayerId="me" roomCode="ABC123" canMute={canMute} reconnecting={reconnecting} onClose={onClose} />
  </SafetyProvider></GuestProvider>
);
const _press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const _list = () => screen.getByRole('dialog', { name: 'Players' });
const _names = () => within(_list()).getAllByRole('listitem').map(row => within(row).getByRole('heading').textContent);

beforeEach(() => {
  localStorage.clear();
  saveGuestSession('Ada');
  mockSession = null;
  calls.length = 0;
  onClose.mockClear();
  jest.mocked(trackEvent).mockClear();
  block = () => ({ body: { blocked: true } });
  unblock = () => ({ body: { blocked: false } });
  lines = () => ({ body: { lines: [] } });
  // Like a browser, the first control in the dialog gets the focus.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  AbortSignal.timeout ??= () => new AbortController().signal;
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path, body: init.body && JSON.parse(init.body as string), token: (init.headers as Record<string, string>).Authorization });
    let reply: Reply = { body: {} };
    if (path.startsWith('/api/safety/lines')) reply = lines();
    if (path === '/api/safety/unblock') reply = await unblock();
    if (path === '/api/safety/block') reply = await block();
    if (path === '/api/safety/me') reply = { body: { ageGroup: '18_plus', answeredAt: 1, needs: null, restrictions: [] } };
    if (path === '/api/auth/guest') reply = { body: { token: 'guest-token', session: { sessionId: 's', displayName: 'Ada', expiresAt: Date.now() + 86_400_000 } } };
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body };
  }) as unknown as typeof fetch;
});
const originalFetch = global.fetch;
afterEach(async () => { global.fetch = originalFetch; await act(async () => { await i18n.changeLanguage('en'); }); });

it('lists every other person, also one who left, and no bots', () => {
  render(_view());
  expect(_names()).toEqual(['Kim', 'Sam']);
  const sam = screen.getByRole('listitem', { name: 'Sam' });
  expect(within(sam).getByText('Left')).toBeVisible();
  expect(within(screen.getByRole('listitem', { name: 'Kim' })).queryByText('Left')).toBeNull();
  _press('Close');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('says so when everyone else is a bot', () => {
  render(_view(players.slice(0, 1)));
  expect(_list()).toHaveTextContent('Nobody else is here.');
});

it('says in French only that the person is not told', async () => {
  await act(async () => { await i18n.changeLanguage('fr'); });
  render(_view());
  _press('Bloquer Kim');
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Cette personne ne sera pas prévenue.');
});

it('asks before a block, with the focus on Cancel, and sends nothing on Cancel', async () => {
  render(_view());
  const trigger = screen.getByRole('button', { name: 'Block Kim' });
  trigger.focus();
  fireEvent.click(trigger);
  const question = screen.getByRole('alertdialog', { name: 'Block Kim?' });
  expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await act(async () => _press('Cancel'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(calls).toEqual([]);
  expect(safety.blocked.size).toBe(0);
});

it('marks the player at once and sends one request for a double press', async () => {
  const answer = _later();
  block = () => answer.reply;
  render(_view());
  _press('Block Kim');
  const confirm = screen.getByRole('button', { name: 'Block' });
  await act(async () => { confirm.click(); confirm.click(); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  expect(within(kim).getByText('Blocked')).toBeVisible();
  expect(within(kim).getByRole('button', { name: 'Unblock Kim' })).toBeVisible();
  // A list from before the block must not take the mark away.
  act(() => safety.syncBlocked([]));
  expect(safety.blocked.has('kim')).toBe(true);
  await act(async () => answer.finish({ body: { blocked: true } }));
  expect(safety.blocked.has('kim')).toBe(true);
  expect(_blocks()).toEqual([{ path: '/api/safety/block', body: { playerId: 'kim' }, token: 'Bearer guest-token' }]);
  expect(trackEvent).not.toHaveBeenCalled();
});

it.each(['while the block is on its way', 'after it is saved'])('does not unblock on a second Enter %s', async when => {
  const answer = _later();
  block = () => answer.reply;
  render(_view());
  const trigger = screen.getByRole('button', { name: 'Block Kim' });
  trigger.focus();
  fireEvent.click(trigger);
  const confirm = screen.getByRole('button', { name: 'Block' });
  confirm.focus();
  await act(async () => confirm.click());
  if (when === 'after it is saved') await act(async () => answer.finish({ body: { blocked: true } }));
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  // Still at Kim for the next Tab, but on nothing that Enter presses.
  expect(kim).toContainElement(document.activeElement as HTMLElement);
  expect(document.activeElement!.tagName).not.toBe('BUTTON');
  await act(async () => (document.activeElement as HTMLElement).click());
  await act(async () => answer.finish({ body: { blocked: true } }));
  expect(calls.map(call => call.path)).not.toContain('/api/safety/unblock');
  expect(within(kim).getByText('Blocked')).toBeVisible();
});

it.each(['Cancel', 'Block'])('does not unblock on a second Enter after %s when another tab blocked the player meanwhile', async answer => {
  render(_view());
  const trigger = screen.getByRole('button', { name: 'Block Kim' });
  trigger.focus();
  fireEvent.click(trigger);
  act(() => safety.syncBlocked(['kim']));
  await act(async () => _press(answer));
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  expect(kim).toContainElement(document.activeElement as HTMLElement);
  expect(document.activeElement!.tagName).not.toBe('BUTTON');
  expect(within(kim).getByRole('button', { name: 'Unblock Kim' })).toBeVisible();
});

it('takes the mark back when the block fails, says so, and can try again', async () => {
  block = () => ({ status: 500, body: { error: 'Broken' } });
  render(_view());
  _press('Block Kim');
  await act(async () => _press('Block'));
  expect(safety.blocked.has('kim')).toBe(false);
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't block Kim. Try again.");
  expect(trackEvent).not.toHaveBeenCalled();
  block = () => ({ body: { blocked: true } });
  await act(async () => _press('Block'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(safety.blocked.has('kim')).toBe(true);
});

describe('a block the server did not save', () => {
  let answer: ReturnType<typeof _later>;
  let app: ReturnType<typeof render>;
  beforeEach(async () => {
    answer = _later();
    block = () => answer.reply;
    app = render(_view());
    _press('Block Kim');
    await act(async () => _press('Block'));
  });
  const _fail = () => act(async () => answer.finish({ status: 500, body: { error: 'Broken' } }));

  it('is known in the update that takes the mark back, until the next try', async () => {
    await _fail();
    expect([...safety.blocked, '/', ...safety.failedBlocks]).toEqual(['/', 'kim']);
    answer = _later();
    await act(async () => _press('Block'));
    expect([...safety.blocked, '/', ...safety.failedBlocks]).toEqual(['kim', '/']);
    await act(async () => answer.finish({ body: { blocked: true } }));
    expect([...safety.blocked, '/', ...safety.failedBlocks]).toEqual(['kim', '/']);
  });

  it('is over with an unblock', async () => {
    await _fail();
    await act(async () => { void safety.unblock('kim'); });
    expect(safety.failedBlocks.size).toBe(0);
  });

  it('does not count when an unblock replaced it', async () => {
    await act(async () => { void safety.unblock('kim'); });
    await _fail();
    expect(safety.failedBlocks.size).toBe(0);
  });

  it('is over once the server lists it, and a later list without it is no failure', async () => {
    await _fail();
    act(() => safety.syncBlocked([]));
    expect([...safety.failedBlocks]).toEqual(['kim']);
    act(() => safety.syncBlocked(['kim']));
    act(() => safety.syncBlocked([]));
    expect(safety.failedBlocks.size).toBe(0);
  });

  it('is not shown to someone who signed in meanwhile', async () => {
    mockSession = { user: { id: 'other' }, access_token: 'account-token' } as Session;
    await act(async () => app.rerender(_view()));
    await _fail();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(safety.failedBlocks.size).toBe(0);
  });
});

it('shows a failed unblock only to the player who asked for it', async () => {
  const answer = _later();
  const app = render(_view());
  act(() => safety.syncBlocked(['kim']));
  unblock = () => answer.reply;
  await act(async () => _press('Unblock Kim'));
  mockSession = { user: { id: 'other' }, access_token: 'account-token' } as Session;
  await act(async () => app.rerender(_view()));
  await act(async () => answer.finish({ status: 500, body: { error: 'Broken' } }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('dialog', { name: /unblock/i })).toBeNull();
  expect(screen.queryByText("Couldn't unblock this player. Try again.")).toBeNull();
});

it('unblocks without a question and leaves an earlier mute in place', async () => {
  render(_view(players, true));
  act(() => { safety.toggleMute('kim'); safety.syncBlocked(['kim']); });
  await act(async () => _press('Unblock Kim'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(calls.at(-1)).toMatchObject({ path: '/api/safety/unblock', body: { playerId: 'kim' } });
  expect(screen.getByRole('button', { name: 'Unmute Kim' })).toBeVisible();
  expect([...safety.muted]).toEqual(['kim']);
});

it('drops an open block question when someone else signs in, and nobody waits for it', async () => {
  const app = render(_view());
  let asked!: Promise<boolean>;
  act(() => { asked = safety.block({ playerId: 'kim', name: 'Kim' }); });
  expect(screen.getByRole('alertdialog', { name: 'Block Kim?' })).toBeVisible();
  mockSession = { user: { id: 'other' }, access_token: 'account-token' } as Session;
  await act(async () => app.rerender(_view()));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await expect(asked).resolves.toBe(false);
  expect(_blocks()).toEqual([]);
});

it('sends an account’s own token', async () => {
  mockSession = { user: { id: 'me' }, access_token: 'account-token' } as Session;
  render(_view());
  _press('Block Kim');
  await act(async () => _press('Block'));
  expect(_blocks()[0].token).toBe('Bearer account-token');
});

it('offers Mute only where there is voice, and only for people who can be in it', () => {
  const { rerender } = render(_view());
  expect(screen.queryByRole('button', { name: /^Mute/ })).toBeNull();
  rerender(_view([...players, _player('gus', 'Gus', { isGuest: true })], true));
  expect(screen.getAllByRole('button', { name: /^Mute/ })).toHaveLength(1);
  _press('Mute Kim');
  expect(JSON.parse(localStorage.getItem('literati_muted_players')!)).toEqual(['kim']);
  _press('Unmute Kim');
  expect(JSON.parse(localStorage.getItem('literati_muted_players')!)).toEqual([]);
});

it('keeps Mute for someone who is reconnecting, and does not say that they left', () => {
  const { rerender } = render(_view(players, true, { [SAM]: {} }));
  const sam = screen.getByRole('listitem', { name: 'Sam' });
  expect(within(sam).queryByText('Left')).toBeNull();
  expect(within(sam).getByRole('button', { name: 'Mute Sam' })).toBeVisible();
  rerender(_view(players, true));
  expect(within(sam).getByText('Left')).toBeVisible();
  expect(within(sam).queryByRole('button', { name: 'Mute Sam' })).toBeNull();
});

it('shows the last line of a player, and no longer quotes it after a block', () => {
  const app = render(_view());
  act(() => safety.heardLine('kim', LINE));
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  expect(kim).toHaveTextContent('Not a chance');
  expect(within(kim).getByRole('button', { name: 'Report this line from Kim' })).toHaveTextContent('Report this line');
  expect(safety.lastLineOf('kim')).toEqual(LINE);
  expect(safety.lastLineOf(SAM)).toBeNull();
  act(() => safety.syncBlocked(['kim']));
  // The server also stops sending the lines of a blocked player.
  app.rerender(_view([players[0], _player('kim', 'Kim')]));
  expect(kim).not.toHaveTextContent('Not a chance');
  expect(within(kim).getByRole('button', { name: 'Report this line from Kim' })).toBeVisible();
});

it.each([
  ['the other lines stay', { given: [OTHER_CLIP], denied: [] }],
  ['no line stays', undefined],
])('no longer shows or reports a line that was removed when %s', (_case, customTaunts) => {
  const app = render(_view());
  act(() => safety.heardLine('kim', LINE));
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  expect(kim).toHaveTextContent('Not a chance');
  app.rerender(_view([players[0], { ...KIM, customTaunts }]));
  expect(kim).not.toHaveTextContent('Not a chance');
  expect(within(kim).queryByRole('button', { name: 'Report this line from Kim' })).toBeNull();
  expect(within(kim).getByRole('button', { name: 'Report Kim' })).toBeVisible();
});

it.each([
  ['left', {}],
  ['is reconnecting', { kim: {} }],
])('still reports the last line of someone who %s, whose seat has no lines', (_case, reconnecting) => {
  render(_view([players[0], _player('kim', 'Kim', { isBot: true })], false, reconnecting));
  act(() => safety.heardLine('kim', LINE));
  const kim = screen.getByRole('listitem', { name: 'Kim' });
  expect(kim).toHaveTextContent('Not a chance');
  expect(within(kim).getByRole('button', { name: 'Report this line from Kim' })).toBeVisible();
});

describe('the last line of a player at the table, where the list is not always open', () => {
  const GONE = _player('kim', 'Kim', { customTaunts: { given: [OTHER_CLIP], denied: [] } });
  const NO_LINES = _player('kim', 'Kim');
  const BOT = _player('kim', 'Kim', { isBot: true });
  let app: ReturnType<typeof render>;

  function _table(kim: GamePlayer | null, { open = false, reconnecting = {} } = {}) {
    return (
      <GuestProvider><SafetyProvider>
        <Probe />
        {kim && <TableVoiceControl players={[players[0], kim]} bubble={null} muted roomCode="ABC123" move={null} declarationActive={false} getDisplayName={id => id} />}
        {kim && open && <PlayersDialog players={[players[0], kim]} myPlayerId="me" roomCode="ABC123" reconnecting={reconnecting} onClose={onClose} />}
      </SafetyProvider></GuestProvider>
    );
  }
  const _send = (...table: Parameters<typeof _table>) => app.rerender(_table(...table));
  const _expectLine = (isThere: boolean) => {
    const kim = screen.getByRole('listitem', { name: 'Kim' });
    expect(within(kim).queryAllByText('Not a chance')).toHaveLength(isThere ? 1 : 0);
    expect(within(kim).queryAllByRole('button', { name: 'Report this line from Kim' })).toHaveLength(isThere ? 1 : 0);
  };

  beforeEach(() => {
    saveSafetyAnswer('adult');
    lines = () => ({ status: 500 });
    app = render(_table(KIM));
    act(() => safety.heardLine('kim', LINE));
  });

  it.each([['left', {}], ['is reconnecting', { kim: {} }]])('stays away when it was removed and then its player %s', (_case, reconnecting) => {
    _send(KIM, { open: true });
    _expectLine(true);
    _send(GONE, { open: true });
    _expectLine(false);
    _send(BOT, { open: true, reconnecting });
    _expectLine(false);
  });

  it('stays away when it was removed while the list was closed, also from the report form', async () => {
    _send(NO_LINES);
    _send(BOT);
    _send(BOT, { open: true });
    _expectLine(false);
    await act(async () => _press('Report Kim'));
    expect(screen.getByRole('radio', { name: 'Their name' })).toBeVisible();
    expect(screen.queryByRole('radio', { name: 'A custom line' })).toBeNull();
  });

  it('can still be reported when nobody removed it and a bot has the seat', async () => {
    _send(BOT);
    _send(BOT, { open: true });
    _expectLine(true);
    await act(async () => _press('Report this line from Kim'));
    expect(screen.getByRole('radio', { name: 'Not a chance' })).toBeChecked();
  });

  it('is back after a block and an unblock, however late the server sends it', async () => {
    act(() => safety.syncBlocked(['kim']));
    _send(NO_LINES);
    act(() => safety.syncBlocked([]));
    _send({ ...NO_LINES, cardCount: 3 });
    _send({ ...KIM, cardCount: 3 }, { open: true });
    _expectLine(true);
    _send(BOT, { open: true });
    _expectLine(true);
  });

  it('stays away when it was removed during a block', () => {
    act(() => safety.syncBlocked(['kim']));
    _send(NO_LINES);
    act(() => safety.syncBlocked([]));
    _send(BOT, { open: true });
    _expectLine(false);
  });

  it('stays away when its player changed it before the next game', () => {
    _send(null);
    _send(GONE);
    _send(BOT, { open: true });
    _expectLine(false);
  });
});

it.each<[Language, string]>([['en', 'Kim'], ['ja', 'Kim'], ['fr', 'Kim'], ['es', 'Kim'], ['pt-BR', 'Kim']])('names every control in %s', async (language, name) => {
  await act(async () => { await i18n.changeLanguage(language); });
  render(_view(players, true));
  act(() => safety.heardLine('kim', LINE));
  const row = screen.getByRole('listitem', { name });
  const labels = within(row).getAllByRole('button').map(button => button.getAttribute('aria-label')!);
  expect(labels).toHaveLength(4);
  for (const button of within(row).getAllByRole('button')) {
    expect(button.getAttribute('aria-label')).toContain(name);
    expect(button.textContent).not.toMatch(/^safety\./);
  }
  expect(new Set(labels).size).toBe(4);
  for (const button of screen.getAllByRole('button')) expect(button).toHaveAccessibleName(/^(?!.*safety\.).+$/);
});

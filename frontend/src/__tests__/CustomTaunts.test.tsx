import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CustomTaunts from '@/components/CustomTaunts';
import AccountPreferences from '@/components/AccountPreferences';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import * as Safety from '@/contexts/SafetyContext';
import { RewardsProvider } from '@/contexts/RewardsContext';
import { ApiError, createMyTaunt, getMyTaunts, rewardRequest, saveMyTaunt } from '@/lib/api';
import type { TauntLibrary, TauntSlot } from '@/types/taunts';

jest.mock('@/contexts/AccountContext', () => ({ useAccount: jest.fn(), useAccountProfile: jest.fn() }));
jest.mock('@/lib/legendaryVoice', () => ({
  ...jest.requireActual('@/lib/legendaryVoice'), playAvatarPreview: jest.fn(),
}));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'), getMyTaunts: jest.fn(), createMyTaunt: jest.fn(), saveMyTaunt: jest.fn(), rewardRequest: jest.fn(),
}));

const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
const empty: TauntLibrary = { slots: [], remaining: 10, resetAt: nextMonth };
const sly: TauntSlot = { outcome: 'given', slot: 7, text: 'Take it!', avatarId: 'avatar-13', audioUrl: '/sly.wav', remaining: 9, resetAt: nextMonth };
const mango: TauntSlot = { ...sly, text: 'All yours!', avatarId: 'avatar-14', audioUrl: '/mango.wav', remaining: 8 };
const given = 'When I give a card';
const denied = 'When I say no';
const play = jest.fn();
const pause = jest.fn();
const audio = jest.fn(() => ({ play, pause }));

function _group(name: string) {
  return within(screen.getByRole('group', { name }));
}

function _write(name: string, text: string) {
  const input = _group(name).getByRole('textbox', { name: name + ' New line' });
  fireEvent.change(input, { target: { value: text } });
  return input;
}

function _session(token = 'signed-in') {
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: token, user: { id: 'owner' } } } as ReturnType<typeof useAccount>);
}

beforeEach(() => {
  _session();
  jest.mocked(getMyTaunts).mockReset().mockResolvedValue(empty);
  jest.mocked(createMyTaunt).mockReset().mockResolvedValue({ slot: sly });
  jest.mocked(saveMyTaunt).mockReset();
  play.mockReset().mockResolvedValue(undefined);
  pause.mockReset();
  audio.mockClear();
  global.Audio = audio as unknown as typeof Audio;
});

it('publishes the line with a play button, clears the composer, and appends beyond two saved lines', async () => {
  const previous = [sly, { ...sly, slot: 9, text: 'Enjoy!' }];
  const next = { ...sly, slot: 28, text: 'Fine!', remaining: 7 };
  jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: previous, remaining: 8 });
  let complete!: (response: { slot: TauntSlot }) => void;
  jest.mocked(createMyTaunt).mockReturnValueOnce(new Promise(resolve => { complete = resolve; })).mockResolvedValueOnce({ slot: next });

  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('button', { name: 'Play “Take it!”' });
  const group = _group(given);
  expect(group.queryByRole('textbox')).toBeNull();
  expect(_group(denied).getAllByRole('textbox')).toHaveLength(1);
  expect(screen.getAllByText(/generations left this month/)).toHaveLength(1);
  fireEvent.click(group.getByRole('button', { name: 'Add another line' }));
  expect(group.getByRole('textbox')).toHaveFocus();
  _write(given, ' Fine! ');
  fireEvent.click(group.getByRole('button', { name: 'Generate' }));
  expect(group.getByRole('button', { name: 'Creating your voice…' })).toBeDisabled();
  expect(createMyTaunt).toHaveBeenCalledWith('signed-in', 'given', { text: 'Fine!', avatarId: 'avatar-13' });
  await act(async () => { complete({ slot: next }); });
  expect(group.getAllByRole('listitem')).toHaveLength(3);
  expect(group.getByText('Fine!')).toBeVisible();
  expect(group.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('7 of 10 generations left this month')).toBeVisible();
  expect(audio).toHaveBeenCalledTimes(1);
  fireEvent.click(group.getByRole('button', { name: 'Play “Fine!”' }));
  expect(audio).toHaveBeenCalledTimes(2);
  expect(createMyTaunt).toHaveBeenCalledTimes(1);

  fireEvent.click(group.getByRole('button', { name: 'Add another line' }));
  expect(group.getByRole('textbox')).toHaveValue('');
  _write(given, 'Fine!');
  fireEvent.click(group.getByRole('button', { name: 'Generate' }));
  await waitFor(() => expect(group.queryByRole('textbox')).toBeNull());
  expect(group.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByText('7 of 10 generations left this month')).toBeVisible();
});

it('keeps a saved line when autoplay is blocked and offers manual playback', async () => {
  play.mockRejectedValueOnce(new Error('NotAllowedError'));
  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  _write(given, sly.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  expect(await screen.findByText('Press Play to hear your line.')).toBeVisible();
  fireEvent.click(_group(given).getByRole('button', { name: 'Play “Take it!”' }));
  expect(play).toHaveBeenCalledTimes(2);
  expect(createMyTaunt).toHaveBeenCalledTimes(1);
});

it('uses one allowance for Sly and Mango and restores their own library through the Collection', async () => {
  jest.mocked(useAccountProfile).mockReturnValue({
    profile: { display_name: 'Ada', avatar_id: 'avatar-13', default_language: 'en', nickname_suggestion: null },
    failed: false, retry: jest.fn(), save: jest.fn(),
  });
  const progress = {
    catalog: [{ id: 'avatar-13', kind: 'avatar', games: 5 }, { id: 'avatar-14', kind: 'avatar', games: 15 }],
    owned: ['avatar-13', 'avatar-14'], total: 15, unseen: [], equipped: { avatarId: 'avatar-13', deckId: 'classic' },
  };
  jest.mocked(rewardRequest).mockResolvedValueOnce(progress)
    .mockResolvedValueOnce({ ...progress, equipped: { ...progress.equipped, avatarId: 'avatar-14' } }).mockResolvedValueOnce(progress);
  const recordings = [sly];
  let remaining = 9;
  jest.mocked(getMyTaunts).mockImplementation(async (_token, id) => ({ ...empty, slots: recordings.filter(slot => slot.avatarId === id), remaining }));
  jest.mocked(createMyTaunt).mockImplementation(async () => {
    recordings.push(mango);
    remaining--;
    return { slot: mango };
  });

  render(<RewardsProvider><AccountPreferences /></RewardsProvider>);
  fireEvent.click(screen.getByText('Custom taunts'));
  fireEvent.click(await screen.findByRole('button', { name: 'Play “Take it!”' }));
  expect(audio).toHaveBeenLastCalledWith('/sly.wav');
  fireEvent.click(screen.getByText('Collection'));
  fireEvent.click(await screen.findByRole('button', { name: 'Preview Mango' }));
  expect(getMyTaunts).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Equip' }));
  await screen.findByRole('heading', { name: 'Mango’s lines' });
  await screen.findByRole('textbox', { name: given + ' New line' });
  expect(pause).toHaveBeenCalled();
  expect(screen.queryByText(sly.text)).toBeNull();
  expect(screen.getByText('9 of 10 generations left this month')).toBeVisible();
  _write(given, mango.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  await waitFor(() => expect(audio).toHaveBeenLastCalledWith('/mango.wav'));
  expect(createMyTaunt).toHaveBeenCalledWith('signed-in', 'given', { text: mango.text, avatarId: 'avatar-14' });

  fireEvent.click(screen.getByRole('button', { name: 'Preview Sly' }));
  fireEvent.click(screen.getByRole('button', { name: 'Equip' }));
  await screen.findByRole('heading', { name: 'Sly’s lines' });
  fireEvent.click(await screen.findByRole('button', { name: 'Play “Take it!”' }));
  expect(audio).toHaveBeenLastCalledWith('/sly.wav');
  expect(screen.queryByText(mango.text)).toBeNull();
  expect(screen.getByText('8 of 10 generations left this month')).toBeVisible();
  expect(jest.mocked(getMyTaunts).mock.calls.map(([, id]) => id)).toEqual(['avatar-13', 'avatar-14', 'avatar-13']);
});

it('allows playback and removal at zero, keeps a failed removal, and returns to an empty composer', async () => {
  jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly], remaining: 0 });
  jest.mocked(saveMyTaunt).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ slot: { ...sly, text: '', avatarId: null, audioUrl: null, remaining: 0 } });
  render(<CustomTaunts avatarId="avatar-13" />);
  const replay = await screen.findByRole('button', { name: 'Play “Take it!”' });
  const remove = screen.getByRole('button', { name: 'Remove “Take it!”' });
  _write(denied, 'No!');
  expect(_group(denied).getByRole('button', { name: 'Generate' })).toBeDisabled();
  fireEvent.click(replay);
  expect(audio).toHaveBeenCalledWith('/sly.wav');
  fireEvent.click(remove);
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t remove this line');
  expect(replay).toBeVisible();
  fireEvent.click(remove);
  expect(saveMyTaunt).toHaveBeenLastCalledWith('signed-in', 'given', 7, { text: '', avatarId: 'avatar-13' });
  expect(await screen.findByText('Line removed.')).toBeVisible();
  expect(_group(given).queryByRole('listitem')).toBeNull();
  expect(_group(given).getByRole('textbox')).toHaveValue('');
  expect(screen.getByText('0 of 10 generations left this month')).toBeVisible();
  expect(createMyTaunt).not.toHaveBeenCalled();
});

it('keeps the lowest confirmed account allowance when two outcomes finish out of order', async () => {
  let complete!: (response: { slot: TauntSlot }) => void;
  jest.mocked(createMyTaunt).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce({ slot: { ...sly, text: 'No way!', outcome: 'denied', remaining: 8 } });
  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  _write(given, sly.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  _write(denied, 'No way!');
  fireEvent.click(_group(denied).getByRole('button', { name: 'Generate' }));
  await screen.findByText('8 of 10 generations left this month');
  await act(async () => { complete({ slot: sly }); });
  expect(screen.getByText('8 of 10 generations left this month')).toBeVisible();
  expect(_group(given).getByText(sly.text)).toBeVisible();
  expect(_group(denied).getByText('No way!')).toBeVisible();
});

it.each([true, false])('publishes a late save without autoplay after switching characters (returned to Sly: %s)', async returned => {
  let complete!: (response: { slot: TauntSlot }) => void;
  jest.mocked(createMyTaunt).mockReturnValue(new Promise(resolve => { complete = resolve; }));
  const view = render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  _write(given, sly.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  view.rerender(<CustomTaunts avatarId="avatar-14" />);
  await screen.findByRole('group', { name: given });
  if (returned) {
    view.rerender(<CustomTaunts avatarId="avatar-13" />);
    await screen.findByRole('group', { name: given });
  }
  const draft = _write(given, 'My new draft');
  await act(async () => { complete({ slot: sly }); });
  expect(draft).toHaveValue('My new draft');
  expect(screen.getByText('9 of 10 generations left this month')).toBeVisible();
  if (returned) expect(screen.getByText(sly.text)).toBeVisible();
  else expect(screen.queryByText(sly.text)).toBeNull();
  expect(audio).not.toHaveBeenCalled();
});

it('reloads a library read started before a save completed while switching back to the character', async () => {
  let finishRead!: (value: TauntLibrary) => void;
  let finishSave!: (value: { slot: TauntSlot }) => void;
  jest.mocked(getMyTaunts).mockResolvedValueOnce(empty).mockResolvedValueOnce(empty)
    .mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }))
    .mockResolvedValueOnce({ ...empty, slots: [sly], remaining: 9 });
  jest.mocked(createMyTaunt).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve; }));
  const view = render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  _write(given, sly.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  view.rerender(<CustomTaunts avatarId="avatar-14" />);
  await screen.findByRole('group', { name: given });
  view.rerender(<CustomTaunts avatarId="avatar-13" />);
  await act(async () => { finishSave({ slot: sly }); });
  await act(async () => { finishRead(empty); });
  expect(await screen.findByText(sly.text)).toBeVisible();
  expect(audio).not.toHaveBeenCalled();
  expect(getMyTaunts).toHaveBeenCalledTimes(4);
});

it('ignores a late library read after switching to another character', async () => {
  let complete!: (value: TauntLibrary) => void;
  jest.mocked(getMyTaunts).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  const view = render(<CustomTaunts avatarId="avatar-13" />);
  view.rerender(<CustomTaunts avatarId="avatar-14" />);
  await screen.findByRole('group', { name: given });
  const draft = _write(given, 'My Mango draft');
  await act(async () => { complete({ ...empty, slots: [sly], remaining: 9 }); });
  expect(screen.queryByText(sly.text)).toBeNull();
  expect(draft).toHaveValue('My Mango draft');
});

it.each([
  [400, '', 'Use up to 30 characters'], [403, '', 'Sign in'], [409, '', 'Another line'],
  [429, '', 'all 10 generations'], [502, '', 'Couldn’t create'], [503, '', 'unavailable'],
  [503, 'recording_credits_unavailable', 'out of recording credits'], [429, 'site_recording_limit', 'shared recording limit'],
  [429, 'save_rate_limited', 'Try again in an hour'], [502, 'audio_too_long', 'over 3 seconds'],
] as const)('keeps existing recordings and the draft on generation failure %s %s', async (status, code, message) => {
  jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly], remaining: 9 });
  jest.mocked(createMyTaunt).mockRejectedValue(new ApiError(status, 'private provider details', { code }));
  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  fireEvent.click(_group(given).getByRole('button', { name: 'Add another line' }));
  const draft = _write(given, 'My new line');
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(draft).toHaveValue('My new line');
  expect(screen.getByText(sly.text)).toBeVisible();
  expect(screen.getByText('9 of 10 generations left this month')).toBeVisible();
});

it('refreshes the shared counter when the server reports another client spent the last generation', async () => {
  jest.mocked(getMyTaunts).mockResolvedValueOnce({ ...empty, remaining: 1 }).mockRejectedValueOnce(new Error('offline'));
  jest.mocked(createMyTaunt).mockRejectedValue(new ApiError(429, 'exhausted', { code: 'monthly_recording_limit' }));
  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  _write(given, 'Take it');
  _write(denied, 'No way');
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  expect(await screen.findByText('0 of 10 generations left this month')).toBeVisible();
  expect(getMyTaunts).toHaveBeenCalledTimes(2);
  expect(_group(given).getByRole('button', { name: 'Generate' })).toBeDisabled();
  expect(_group(denied).getByRole('button', { name: 'Generate' })).toBeDisabled();
});

it('retains the drafts and pending generation across an account token refresh', async () => {
  let complete!: (value: { slot: TauntSlot }) => void;
  jest.mocked(createMyTaunt).mockReturnValue(new Promise(resolve => { complete = resolve; }));
  const view = render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  const draft = _write(denied, 'Keep this draft');
  _write(given, sly.text);
  fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
  _session('refreshed-token');
  view.rerender(<CustomTaunts avatarId="avatar-13" />);
  await act(async () => { complete({ slot: sly }); });
  expect(screen.getByText(sly.text)).toBeVisible();
  expect(draft).toHaveValue('Keep this draft');
  expect(play).toHaveBeenCalledTimes(1);
});

it('renews the shared allowance at the UTC month boundary without losing either draft', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-11-30T23:59:59Z'));
  try {
    jest.mocked(getMyTaunts).mockResolvedValue({ slots: [], remaining: 0, resetAt: '2026-12-01T00:00:00Z' });
    render(<CustomTaunts avatarId="avatar-13" />);
    await act(async () => {});
    const draft = _write(given, 'Next month!');
    _write(denied, 'Nope!');
    expect(_group(given).getByRole('button', { name: 'Generate' })).toBeDisabled();
    expect(screen.getByText('You can record again on Dec 1 (UTC).')).toBeVisible();
    act(() => { jest.advanceTimersByTime(1001); });
    expect(draft).toHaveValue('Next month!');
    expect(screen.getByText('10 of 10 generations left this month')).toBeVisible();
    expect(_group(given).getByRole('button', { name: 'Generate' })).toBeEnabled();
    expect(_group(denied).getByRole('button', { name: 'Generate' })).toBeEnabled();
  } finally { jest.useRealTimers(); }
});

it('counts Unicode code points and rejects control characters and long text', async () => {
  render(<CustomTaunts avatarId="avatar-13" />);
  await screen.findByRole('group', { name: given });
  const generate = _group(given).getByRole('button', { name: 'Generate' });
  expect(generate).toBeDisabled();
  _write(given, '👩‍💻');
  expect(_group(given).getByText('3/30 characters')).toBeVisible();
  _write(given, '😀'.repeat(30));
  expect(generate).toBeEnabled();
  _write(given, '😀'.repeat(31));
  expect(generate).toBeDisabled();
  _write(given, 'bad\u0001');
  expect(generate).toBeDisabled();
});

it('retries failed loading and filters out inactive recordings', async () => {
  jest.mocked(getMyTaunts).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...empty, slots: [sly] });
  render(<CustomTaunts avatarId="avatar-14" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Couldn’t load taunts. Try again' }));
  expect(await screen.findByRole('textbox', { name: given + ' New line' })).toBeVisible();
  expect(screen.queryByText(sly.text)).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
});

it.each([null, 'unknown'])('waits for a valid avatar before loading (%s)', avatarId => {
  render(<CustomTaunts avatarId={avatarId} />);
  expect(screen.getByRole('status')).toHaveTextContent('Choose and save an account avatar');
  expect(getMyTaunts).not.toHaveBeenCalled();
});

it('loads only when a signed-in player opens settings, and keeps drafts when the disclosure closes', async () => {
  jest.mocked(useAccount).mockReturnValue({ session: null } as ReturnType<typeof useAccount>);
  const view = render(<CustomTaunts avatarId="avatar-13" />);
  expect(getMyTaunts).not.toHaveBeenCalled();
  view.unmount();
  _session();
  jest.mocked(useAccountProfile).mockReturnValue({ profile: { display_name: 'Ada', avatar_id: 'avatar-13', default_language: 'en' }, failed: false, retry: jest.fn(), save: jest.fn() });
  const settings = render(<AccountPreferences />);
  expect(getMyTaunts).not.toHaveBeenCalled();
  const disclosure = screen.getByText('Custom taunts');
  fireEvent.click(disclosure);
  await screen.findByRole('group', { name: given });
  const draft = _write(given, 'My draft');
  fireEvent.click(disclosure);
  expect(draft).not.toBeVisible();
  fireEvent.click(disclosure);
  expect(draft).toHaveValue('My draft');
  expect(getMyTaunts).toHaveBeenCalledTimes(1);
  expect(settings.container.querySelector('form form')).toBeNull();
});

describe('a line the rules do not allow', () => {
  it.each([
    [422, 'text_refused', "You can't use that text. Try something else."],
    [429, 'text_refused_limited', 'Too many tries. Try again in an hour.'],
    [503, 'safety_unavailable', "Couldn't check your account. Try again."],
    [403, 'lines_off', 'Couldn’t save. Your previous recording and allowance are unchanged.'],
  ])('keeps the text and the old line after %i %s', async (status, code, message) => {
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly] });
    jest.mocked(createMyTaunt).mockRejectedValueOnce(new ApiError(status, 'Server text', { code }));
    render(<CustomTaunts avatarId="avatar-13" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add another line' }));
    _write(given, 'Some text');
    fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(_group(given).getByRole('textbox')).toHaveValue('Some text');
    expect(_group(given).getByRole('button', { name: 'Generate' })).toBeEnabled();
    fireEvent.click(_group(given).getByRole('button', { name: 'Play “Take it!”' }));
    expect(audio).toHaveBeenLastCalledWith('/sly.wav');
  });

  it('says that a hidden line was removed, and leaves room for another one', async () => {
    const hidden = { ...sly, hidden: true, audioUrl: null };
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [hidden, { ...hidden, outcome: 'denied', slot: 8, text: '' }] });
    jest.mocked(saveMyTaunt).mockResolvedValueOnce({ slot: { ...sly, text: '', avatarId: null, audioUrl: null } });
    render(<CustomTaunts avatarId="avatar-13" />);
    expect(await screen.findAllByText('This line was removed. You can write a new one.')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Play/ })).toBeNull();
    expect(_group(given).getByRole('textbox')).toBeEnabled();
    expect(_group(denied).getByRole('textbox')).toBeEnabled();
    fireEvent.click(_group(given).getByRole('button', { name: 'Remove “Take it!”' }));
    await waitFor(() => expect(_group(given).queryByRole('listitem')).toBeNull());
    expect(_group(denied).getByRole('button', { name: 'Remove this line' })).toBeVisible();
  });

  it('shows the notice for a removed line until the player removes it', async () => {
    const notice: TauntSlot = { ...sly, text: '', audioUrl: null, hidden: true };
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [notice] });
    jest.mocked(saveMyTaunt).mockResolvedValueOnce({ slot: { ...sly, text: '', avatarId: null, audioUrl: null } });
    render(<CustomTaunts avatarId="avatar-13" />);
    expect(await screen.findByText('This line was removed. You can write a new one.')).toBeVisible();
    expect(_group(given).getAllByRole('listitem')).toHaveLength(1);
    expect(_group(denied).queryByRole('listitem')).toBeNull();
    fireEvent.click(_group(given).getByRole('button', { name: 'Remove this line' }));
    await waitFor(() => expect(_group(given).queryByRole('listitem')).toBeNull());
    expect(saveMyTaunt).toHaveBeenCalledWith('signed-in', 'given', 7, { text: '', avatarId: 'avatar-13' });
    expect(_group(given).getByRole('textbox')).toBeEnabled();
  });

  it('promises no new line when none is left this month', async () => {
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, remaining: 0, slots: [{ ...sly, hidden: true, audioUrl: null }] });
    render(<CustomTaunts avatarId="avatar-13" />);
    expect(await screen.findByText('This line was removed.')).toBeVisible();
  });
});

describe('who may write lines', () => {
  let safety: jest.SpyInstance;
  const refresh = jest.fn();
  const _as = (state: Partial<Safety.SafetyValue>) => {
    safety = jest.spyOn(Safety, 'useSafety').mockReturnValue({ ...Safety.NO_SAFETY_STEPS, refresh, ...state });
  };
  beforeEach(() => refresh.mockReset().mockResolvedValue(undefined));
  afterEach(() => safety.mockRestore());

  it('shows a teenager nothing and asks the server nothing', () => {
    _as({ ageGroup: '13_to_17' });
    const { container } = render(<CustomTaunts avatarId="avatar-13" />);
    expect(container).toBeEmptyDOMElement();
    expect(getMyTaunts).not.toHaveBeenCalled();
  });

  it('says so when the account could not be checked', () => {
    _as({ ageGroup: null });
    render(<CustomTaunts avatarId="avatar-13" />);
    expect(screen.getByText("Couldn't check your account. Try again.")).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(getMyTaunts).not.toHaveBeenCalled();
  });

  it.each([
    ['lines', 'Custom lines are off for you'], ['suspended', "You can't join rooms right now"],
  ] as const)('shows the notice for %s, and still lets the player remove a line', async (kind, title) => {
    _as({ restrictionOn: () => ({ kind, until: null }) });
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly, { ...sly, slot: 8, text: 'No!', audioUrl: null, hidden: true }] });
    render(<CustomTaunts avatarId="avatar-13" />);
    expect(await screen.findByRole('button', { name: 'Remove “Take it!”' })).toBeEnabled();
    expect(screen.getByText('This line was removed.')).toBeVisible();
    expect(screen.getByRole('heading', { name: title })).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add another line' })).toBeNull();
  });

  it('keeps the keyboard focus in the section after the last line is removed with lines off', async () => {
    _as({ restrictionOn: () => ({ kind: 'lines', until: null }) });
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly] });
    jest.mocked(saveMyTaunt).mockResolvedValueOnce({ slot: { ...sly, text: '', avatarId: null, audioUrl: null } });
    render(<CustomTaunts avatarId="avatar-13" />);
    const remove = await screen.findByRole('button', { name: 'Remove “Take it!”' });
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => expect(screen.getByRole('group', { name: given })).toHaveFocus());
  });

  it('checks once whether they are still off, and lets the player write when they are not', async () => {
    _as({ restrictionOn: () => ({ kind: 'lines', until: null }) });
    const app = render(<CustomTaunts avatarId="avatar-13" />);
    await screen.findByRole('group', { name: given });
    app.rerender(<CustomTaunts avatarId="avatar-13" />);
    expect(refresh).toHaveBeenCalledTimes(1);
    _as({});
    app.rerender(<CustomTaunts avatarId="avatar-13" />);
    expect(_group(given).getByRole('textbox')).toBeEnabled();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each([null, 'name'] as const)('lets a suspended player open the settings and clear a line when the account needs %s', async needs => {
    const requireReady = jest.fn().mockResolvedValue(false);
    _as({ ready: false, needs, requireReady, restrictionOn: () => ({ kind: 'suspended', until: null }) });
    jest.mocked(useAccountProfile).mockReturnValue({ profile: { display_name: 'Ada', avatar_id: 'avatar-13', default_language: 'en' }, failed: false, retry: jest.fn(), save: jest.fn() });
    jest.mocked(getMyTaunts).mockResolvedValue({ ...empty, slots: [sly] });
    jest.mocked(saveMyTaunt).mockResolvedValueOnce({ slot: { ...sly, text: '', avatarId: null, audioUrl: null } });
    render(<AccountPreferences />);
    fireEvent.click(screen.getByText('Custom taunts'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove “Take it!”' }));
    await waitFor(() => expect(_group(given).queryByRole('listitem')).toBeNull());
    expect(saveMyTaunt).toHaveBeenCalledWith('signed-in', 'given', 7, { text: '', avatarId: 'avatar-13' });
    expect(screen.getByText('Custom taunts').closest('details')).toHaveAttribute('open');
    expect(requireReady).not.toHaveBeenCalled();
  });

  it('asks a suspended player for the rules first when those are missing too', async () => {
    const requireReady = jest.fn().mockResolvedValue(false);
    _as({ ready: false, needs: 'rules', requireReady, restrictionOn: () => ({ kind: 'suspended', until: null }) });
    jest.mocked(useAccountProfile).mockReturnValue({ profile: { display_name: 'Ada', avatar_id: 'avatar-13', default_language: 'en' }, failed: false, retry: jest.fn(), save: jest.fn() });
    render(<AccountPreferences />);
    const lines = screen.getByText('Custom taunts').closest('details')!;
    fireEvent.click(screen.getByText('Custom taunts'));
    await waitFor(() => expect(requireReady).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lines.open).toBe(false));
  });

  it('checks the account again when the server says that lines are off', async () => {
    _as({});
    jest.mocked(createMyTaunt).mockRejectedValueOnce(new ApiError(403, 'No', { code: 'lines_off' }));
    render(<CustomTaunts avatarId="avatar-13" />);
    await screen.findByRole('group', { name: given });
    _write(given, 'Some text');
    fireEvent.click(_group(given).getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });
});

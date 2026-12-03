import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CustomTaunts from '@/components/CustomTaunts';
import AccountPreferences from '@/components/AccountPreferences';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import { RewardsProvider } from '@/contexts/RewardsContext';
import { ApiError, getMyTaunts, rewardRequest, saveMyTaunt } from '@/lib/api';
import type { TauntSlot } from '@/types/taunts';

jest.mock('@/contexts/AccountContext', () => ({ useAccount: jest.fn(), useAccountProfile: jest.fn() }));
jest.mock('@/lib/api', () => ({ ...jest.requireActual('@/lib/api'), getMyTaunts: jest.fn(), saveMyTaunt: jest.fn(), rewardRequest: jest.fn() }));
const nextReset = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
const slots: TauntSlot[] = ['given', 'denied'].flatMap(outcome => [0, 1].map(slot => ({
  outcome: outcome as TauntSlot['outcome'], slot: slot as 0 | 1, text: '', avatarId: null, audioUrl: null,
  remaining: 4, resetAt: nextReset,
})));
const play = jest.fn();
const pause = jest.fn();
const audio = jest.fn(() => ({ play, pause }));

beforeEach(() => {
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: 'signed-in' } } as ReturnType<typeof useAccount>);
  jest.mocked(getMyTaunts).mockReset().mockResolvedValue({ slots: slots.map(slot => ({ ...slot })) });
  jest.mocked(saveMyTaunt).mockReset();
  play.mockReset().mockResolvedValue(undefined);
  pause.mockReset();
  audio.mockClear();
  global.Audio = audio as unknown as typeof Audio;
});

it('saves using the saved avatar, previews once and replays without another generation', async () => {
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: '  Enjoy!  ' } });
  let finish!: (value: { slot: TauntSlot }) => void;
  jest.mocked(saveMyTaunt).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByRole('button', { name: 'Creating your voice…' })).toBeDisabled();
  expect(saveMyTaunt).toHaveBeenCalledWith('signed-in', 'given', 0, { text: 'Enjoy!', avatarId: 'avatar-3' });
  await act(async () => { finish({ slot: { ...slots[0], text: 'Enjoy!', avatarId: 'avatar-3', audioUrl: 'https://media.test/enjoy.wav', remaining: 3 } }); });
  expect(input).toHaveValue('Enjoy!');
  expect(within(form).getByText(/3 of 4 recordings left/)).toBeVisible();
  expect(play).toHaveBeenCalledTimes(1);
  expect(audio).toHaveBeenCalledWith('https://media.test/enjoy.wav');
  fireEvent.click(within(form).getByRole('button', { name: 'Replay' }));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
  expect(saveMyTaunt).toHaveBeenCalledTimes(1);
});

it('keeps a successful save when autoplay is blocked and offers replay', async () => {
  play.mockRejectedValue(new Error('NotAllowedError'));
  jest.mocked(saveMyTaunt).mockResolvedValue({ slot: { ...slots[0], text: 'Enjoy!', avatarId: 'avatar-3', audioUrl: 'https://media.test/enjoy.wav', remaining: 3 } });
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'Enjoy!' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByText('Saved. Press Replay to hear your voice.')).toBeVisible();
  expect(within(form).queryByRole('alert')).toBeNull();
  expect(within(form).getByRole('button', { name: 'Replay' })).toBeEnabled();
});

it('saves the same Sly line in the newly equipped Octopus voice before the profile refresh finishes', async () => {
  const slySlot = { ...slots[0], text: 'Enjoy!', avatarId: 'avatar-13', audioUrl: '/sly.wav', remaining: 3 };
  const octopusSlot = { ...slySlot, avatarId: 'avatar-4', audioUrl: '/octopus.wav', remaining: 2 };
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: 'signed-in', user: { id: 'owner' } } } as ReturnType<typeof useAccount>);
  jest.mocked(useAccountProfile).mockReturnValue({
    profile: { display_name: 'Ada', avatar_id: 'avatar-13', default_language: 'en', nickname_suggestion: null },
    failed: false, retry: jest.fn(), save: jest.fn(),
  });
  const progress = { catalog: [], owned: ['avatar-13'], total: 5, unseen: [], equipped: { avatarId: 'avatar-13', deckId: 'classic' } };
  jest.mocked(rewardRequest).mockResolvedValueOnce(progress)
    .mockResolvedValueOnce({ ...progress, equipped: { ...progress.equipped, avatarId: 'avatar-4' } });
  jest.mocked(getMyTaunts).mockResolvedValue({ slots: [slySlot] });
  jest.mocked(saveMyTaunt).mockImplementation(async (_token, _outcome, _slot, body) => ({
    slot: body.avatarId === 'avatar-4' ? octopusSlot : slySlot,
  }));

  render(<RewardsProvider><AccountPreferences /></RewardsProvider>);
  fireEvent.click(screen.getByText('Collection'));
  fireEvent.click(await screen.findByRole('button', { name: 'Preview Octopus' }));
  fireEvent.click(screen.getByRole('button', { name: 'Equip' }));
  const preview = screen.getByRole('region', { name: 'Preview Octopus' });
  expect(await within(preview).findByText('Equipped')).toBeVisible();
  fireEvent.click(screen.getByText('Custom taunts'));
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  expect(input).toHaveValue('Enjoy!');
  fireEvent.click(within(input.closest('form')!).getByRole('button', { name: 'Save' }));
  expect(saveMyTaunt).toHaveBeenCalledWith('signed-in', 'given', 0, { text: 'Enjoy!', avatarId: 'avatar-4' });
  await waitFor(() => expect(audio).toHaveBeenLastCalledWith('/octopus.wav'));
});

it('counts Unicode code points, validates controls, and allows free clears at zero remaining', async () => {
  jest.mocked(getMyTaunts).mockResolvedValue({ slots: [{ ...slots[0], text: 'Old', avatarId: 'avatar-3', audioUrl: 'https://media.test/old.wav', remaining: 0 }, ...slots.slice(1)] });
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'New' } });
  expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(input, { target: { value: '' } });
  expect(within(form).getByRole('button', { name: 'Save' })).toBeEnabled();
  const second = screen.getByRole('textbox', { name: 'When I give a card 2' });
  fireEvent.change(second, { target: { value: '😀'.repeat(30) } });
  expect(within(second.closest('form')!).getByRole('button', { name: 'Save' })).toBeEnabled();
  fireEvent.change(second, { target: { value: '😀'.repeat(31) } });
  expect(within(second.closest('form')!).getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(second, { target: { value: 'bad\u0001' } });
  expect(within(second.closest('form')!).getByRole('button', { name: 'Save' })).toBeDisabled();
});

it.each([400, 403, 409, 429, 502, 503])('retains saved recording and quota on HTTP %s failure', async status => {
  jest.mocked(getMyTaunts).mockResolvedValue({ slots: [{ ...slots[0], text: 'Old', avatarId: 'avatar-3', audioUrl: 'https://media.test/old.wav' }, ...slots.slice(1)] });
  jest.mocked(saveMyTaunt).mockRejectedValue(new ApiError(status, 'server detail'));
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'New' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByRole('alert')).not.toHaveTextContent('server detail');
  expect(within(form).getByText(/4 of 4 recordings left/)).toBeVisible();
  fireEvent.click(within(form).getByRole('button', { name: 'Replay' }));
  expect(audio).toHaveBeenCalledWith('https://media.test/old.wav');
});

it('loads nothing without an account token and keeps the editor outside the preferences form', async () => {
  jest.mocked(useAccount).mockReturnValue({ session: null } as ReturnType<typeof useAccount>);
  const view = render(<CustomTaunts avatarId="avatar-3" />);
  expect(getMyTaunts).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).toBeNull();
  view.unmount();
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: 'signed-in' } } as ReturnType<typeof useAccount>);
  jest.mocked(useAccountProfile).mockReturnValue({ profile: { display_name: 'Ada', avatar_id: 'avatar-3', default_language: 'en' }, failed: false, retry: jest.fn(), save: jest.fn() });
  const settings = render(<AccountPreferences />);
  expect(getMyTaunts).not.toHaveBeenCalled();
  const disclosure = screen.getByText('Custom taunts');
  fireEvent.click(disclosure);
  const draft = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  fireEvent.change(draft, { target: { value: 'Keep my draft!' } });
  fireEvent.click(disclosure);
  expect(draft).not.toBeVisible();
  fireEvent.click(disclosure);
  expect(draft).toHaveValue('Keep my draft!');
  expect(getMyTaunts).toHaveBeenCalledTimes(1);
  expect(settings.container.querySelector('form form')).toBeNull();
});

it('accepts joiners in emoji sequences while counting code points', async () => {
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  fireEvent.change(input, { target: { value: '👩‍💻' } });
  expect(within(input.closest('form')!).getByRole('button', { name: 'Save' })).toBeEnabled();
  expect(within(input.closest('form')!).getByText(/3\/30 characters/)).toBeVisible();
});

it('renews a depleted allowance at the UTC month boundary while edits stay open', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-11-30T23:59:59Z'));
  try {
    jest.mocked(getMyTaunts).mockResolvedValue({ slots: [{ ...slots[0], remaining: 0, resetAt: '2026-12-01T00:00:00Z' }, ...slots.slice(1)] });
    render(<CustomTaunts avatarId="avatar-3" />);
    await act(async () => {});
    const input = screen.getByRole('textbox', { name: 'When I give a card 1' });
    const form = input.closest('form')!;
    fireEvent.change(input, { target: { value: 'Next month!' } });
    expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(within(form).getByText('You can record again on Dec 1 (UTC).')).toBeVisible();
    act(() => { jest.advanceTimersByTime(1001); });
    expect(input).toHaveValue('Next month!');
    expect(within(form).getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(within(form).getByText(/4 of 4 recordings left/)).toBeVisible();
    expect(within(form).queryByText(/record again on/)).toBeNull();
  } finally { jest.useRealTimers(); }
});

it('retries failed loading and explains avatar changes without losing replay', async () => {
  jest.mocked(getMyTaunts).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ slots: [{ ...slots[0], text: 'Old voice', avatarId: 'avatar-1', audioUrl: 'https://media.test/old.wav' }, ...slots.slice(1)] });
  render(<CustomTaunts avatarId="avatar-3" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Couldn’t load taunts. Try again' }));
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  expect(within(form).getByText(/belongs to your previous avatar/)).toBeVisible();
  fireEvent.click(within(form).getByRole('button', { name: 'Replay' }));
  expect(audio).toHaveBeenCalledWith('https://media.test/old.wav');
  expect(within(form).getByRole('button', { name: 'Save' })).toBeEnabled();
});

it('explains a rejected long recording and sends a free clear with the saved avatar', async () => {
  jest.mocked(getMyTaunts).mockResolvedValue({ slots: [{ ...slots[0], text: 'Old voice', avatarId: 'avatar-3', audioUrl: 'https://media.test/old.wav' }, ...slots.slice(1)] });
  jest.mocked(saveMyTaunt).mockRejectedValueOnce(new ApiError(502, 'detail', { code: 'audio_too_long' })).mockResolvedValueOnce({ slot: slots[0] });
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'A long sentence' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByRole('alert')).toHaveTextContent('over 3 seconds');
  fireEvent.change(input, { target: { value: '   ' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(within(form).queryByRole('button', { name: 'Replay' })).toBeNull());
  expect(saveMyTaunt).toHaveBeenLastCalledWith('signed-in', 'given', 0, { text: '', avatarId: 'avatar-3' });
  expect(play).not.toHaveBeenCalled();
});

it('keeps drafts and an in-flight save through an account token refresh', async () => {
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: 'first-token', user: { id: 'same-user' } } } as ReturnType<typeof useAccount>);
  let complete!: (value: { slot: TauntSlot }) => void;
  jest.mocked(saveMyTaunt).mockReturnValue(new Promise(resolve => { complete = resolve; }));
  const view = render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const draft = screen.getByRole('textbox', { name: 'When I say no 1' });
  fireEvent.change(draft, { target: { value: 'Keep my draft!' } });
  fireEvent.change(input, { target: { value: 'Enjoy!' } });
  fireEvent.click(within(input.closest('form')!).getByRole('button', { name: 'Save' }));
  jest.mocked(useAccount).mockReturnValue({ session: { access_token: 'refreshed-token', user: { id: 'same-user' } } } as ReturnType<typeof useAccount>);
  view.rerender(<CustomTaunts avatarId="avatar-3" />);
  await act(async () => {});
  expect(screen.getByRole('textbox', { name: 'When I say no 1' })).toHaveValue('Keep my draft!');
  await act(async () => { complete({ slot: { ...slots[0], text: 'Enjoy!', avatarId: 'avatar-3', audioUrl: 'https://media.test/enjoy.wav', remaining: 3 } }); });
  expect(screen.getByRole('textbox', { name: 'When I give a card 1' })).toHaveValue('Enjoy!');
  expect(play).toHaveBeenCalledTimes(1);
});

it('explains the hourly request limit separately from monthly recording quota', async () => {
  jest.mocked(saveMyTaunt).mockRejectedValue(new ApiError(429, 'detail', { code: 'save_rate_limited' }));
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'Enjoy!' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByRole('alert')).toHaveTextContent('Try again in an hour');
  expect(within(form).getByText(/4 of 4 recordings left/)).toBeVisible();
});

it.each([
  [503, 'recording_credits_unavailable', 'Literati is out of recording credits'],
  [429, 'site_recording_limit', 'Literati has reached its shared recording limit'],
] as const)('explains %s %s and keeps the draft and saved audio', async (status, code, message) => {
  jest.mocked(getMyTaunts).mockResolvedValue({ slots: [{ ...slots[0], text: 'Old', avatarId: 'avatar-3', audioUrl: 'https://media.test/old.wav' }, ...slots.slice(1)] });
  jest.mocked(saveMyTaunt).mockRejectedValue(new ApiError(status, 'provider details', { code }));
  render(<CustomTaunts avatarId="avatar-3" />);
  const input = await screen.findByRole('textbox', { name: 'When I give a card 1' });
  const form = input.closest('form')!;
  fireEvent.change(input, { target: { value: 'New line' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  expect(await within(form).findByRole('alert')).toHaveTextContent(message);
  expect(input).toHaveValue('New line');
  expect(within(form).getByText(/4 of 4 recordings left/)).toBeVisible();
  fireEvent.click(within(form).getByRole('button', { name: 'Replay' }));
  expect(audio).toHaveBeenCalledWith('https://media.test/old.wav');
});

import { fireEvent, render, screen, within } from '@testing-library/react';
import { existsSync } from 'node:fs';
import path from 'node:path';
import AvatarPicker from '@/components/AvatarPicker';
import RewardCollection from '@/components/RewardCollection';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import { setMuted } from '@/lib/audio';
import { i18n, LANGUAGES, t } from '@/lib/i18n';
import en from '@/locales/en.json';
import intros from '@/locales/en-avatar-intros.json';
import { AVATAR_VOICES } from '../../test/avatarVoices';

afterEach(async () => {
  setMuted(false);
  jest.restoreAllMocks();
  await i18n.changeLanguage('en');
});

it('selects each avatar and plays its own recording, including on a repeat tap', () => {
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const select = jest.fn();
  const view = render(<AvatarPicker value="avatar-1" onChange={select} />);
  const frog = screen.getByRole('button', { name: 'Frog' });
  fireEvent.pointerEnter(frog);
  fireEvent.focus(frog);
  expect(frog.querySelector('[data-take]')).toBeNull();
  expect(play).not.toHaveBeenCalled();
  for (const [id, creature, voice] of [...AVATAR_VOICES, AVATAR_VOICES[11]]) {
    const option = screen.getByRole('button', { name: CREATURE_NAMES[creature] });
    fireEvent.click(option);
    view.rerender(<AvatarPicker value={id} onChange={select} />);
    expect(option.querySelector('[data-take="preview"] img:last-child')).toHaveAttribute('src', `/creatures/story/${creature}-hello-v1.webp`);
    expect(screen.getByText(en.avatarRoles[creature])).toBeVisible();
    expect(screen.queryByText(intros[creature])).toBeNull();
    const clip = '/sounds/table/en/' + voice + '/intro.mp3';
    expect(select).toHaveBeenLastCalledWith(id);
    expect(play.mock.contexts.at(-1)).toHaveAttribute('src', clip);
    expect(existsSync(path.join(process.cwd(), 'public', clip))).toBe(true);
  }
  expect(play).toHaveBeenCalledTimes(13);
  view.unmount();
  expect(pause.mock.contexts).toContain(play.mock.contexts.at(-1));
});

it('replaces the quick-picker introduction when a collection preview starts and stops it on the deck tab', () => {
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  render(<>
    <AvatarPicker value="avatar-3" onChange={jest.fn()} />
    <RewardCollection initialReward={{ kind: 'avatar', id: 'avatar-3', games: 0 }} />
  </>);
  expect(play).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Frog', exact: true }));
  const quickPreview = play.mock.contexts.at(-1);
  fireEvent.click(screen.getByRole('button', { name: 'Preview Penguin' }));
  const collectionPreview = play.mock.contexts.at(-1);
  expect(pause.mock.contexts).toContain(quickPreview);
  expect(collectionPreview).toHaveAttribute('src', '/sounds/table/en/penguin/intro.mp3');
  const spotlight = screen.getByRole('region', { name: 'Preview Penguin' });
  expect(within(spotlight).getByText(en.avatarRoles.penguin)).toBeVisible();
  expect(within(spotlight).queryByText(intros.penguin)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Decks' }));
  expect(pause.mock.contexts).toContain(collectionPreview);
  expect(play).toHaveBeenCalledTimes(2);
});

it('keeps taken avatars disabled and lets muted players choose silently', () => {
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const select = jest.fn();
  render(<AvatarPicker value={null} taken={['avatar-2']} onChange={select} />);
  fireEvent.click(screen.getByRole('button', { name: CREATURE_NAMES.crab }));
  expect(select).not.toHaveBeenCalled();
  setMuted(true);
  fireEvent.click(screen.getByRole('button', { name: 'Frog' }));
  expect(select).toHaveBeenCalledWith('avatar-3');
  expect(play).not.toHaveBeenCalled();
});

it('plays a starter’s first meeting once and lets the player replay it after returning', () => {
  setMuted(true);
  const renderPicker = () => render(<RewardCollection initialReward={{ id: 'avatar-2', kind: 'avatar', games: 0 }} />);
  const name = t('rewards.preview', { name: CREATURE_NAMES.crab });
  const chooseCrab = () => fireEvent.click(screen.getByRole('button', { name }));
  const sheet = () => screen.getByRole('region', { name }).querySelector('[data-take] img:last-child');
  const view = renderPicker();
  chooseCrab();
  expect(sheet()).toHaveAttribute('src', '/creatures/story/crab-intro-v1.webp');
  chooseCrab();
  expect(sheet()).toHaveAttribute('src', '/creatures/story/crab-hello-v1.webp');
  view.unmount();
  renderPicker();
  chooseCrab();
  expect(sheet()).toHaveAttribute('src', '/creatures/story/crab-hello-v1.webp');
  fireEvent.click(screen.getByRole('button', { name: 'Replay introduction' }));
  expect(sheet()).toHaveAttribute('src', '/creatures/story/crab-intro-v1.webp');
});

it.each([false, true])('keeps the latest role through delayed room updates (reduced motion %s)', reducedMotion => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = jest.fn().mockReturnValue({ matches: reducedMotion });
  setMuted(true);
  try {
    const select = jest.fn();
    const picker = (id: string) => <AvatarPicker value={id} onChange={select} />;
    const view = render(picker('avatar-1'));
    const frog = screen.getByRole('button', { name: 'Frog' });
    fireEvent.click(frog);
    fireEvent.animationEnd(frog);
    expect(screen.getByText(en.avatarRoles.frog)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Penguin' }));
    view.rerender(picker('avatar-3'));
    expect(screen.getByText(en.avatarRoles.penguin)).toBeVisible();
    view.rerender(picker('avatar-12'));
    expect(screen.getByText(en.avatarRoles.butterfly)).toBeVisible();
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});

it.each(LANGUAGES)('shows the equipped legendary and classic character roles in %s', async language => {
  await i18n.changeLanguage(language);
  const roles = i18n.getResource(language, 'translation', 'avatarRoles');
  expect(Object.keys(roles).sort()).toEqual(Object.keys(CREATURE_NAMES).sort());
  for (const role of Object.values(roles)) expect(role).toEqual(expect.stringMatching(/\S/));

  setMuted(true);
  render(<>
    <AvatarPicker value="avatar-13" onChange={jest.fn()} />
    <RewardCollection initialReward={{ id: 'avatar-1', kind: 'avatar', games: 0 }} />
  </>);
  const quick = within(screen.getByTestId('avatar-picker'));
  expect(quick.getAllByRole('button')).toHaveLength(12);
  expect(quick.getByText(roles.sly)).toBeVisible();
  fireEvent.click(quick.getByRole('button', { name: CREATURE_NAMES.frog }));
  expect(quick.getByText(roles.frog)).toBeVisible();
  const name = t('rewards.preview', { name: CREATURE_NAMES.frog });
  fireEvent.click(screen.getByRole('button', { name }));
  const spotlight = within(screen.getByRole('region', { name }));
  expect(spotlight.getByText(roles.frog)).toBeVisible();
});

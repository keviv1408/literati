import { fireEvent, render, screen } from '@testing-library/react';
import { existsSync } from 'node:fs';
import path from 'node:path';
import AvatarPicker from '@/components/AvatarPicker';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import { setMuted } from '@/lib/audio';
import { AVATAR_VOICES } from '../../test/avatarVoices';

afterEach(() => {
  setMuted(false);
  jest.restoreAllMocks();
});

it('selects each avatar and plays its own recording, including on a repeat tap', () => {
  const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const select = jest.fn();
  const view = render(<AvatarPicker value="avatar-1" onChange={select} />);
  const frog = screen.getByRole('button', { name: 'Frog' });
  fireEvent.pointerEnter(frog);
  fireEvent.focus(frog);
  expect(frog).not.toHaveAttribute('data-shaking');
  expect(play).not.toHaveBeenCalled();
  for (const [id, creature, voice] of [...AVATAR_VOICES, AVATAR_VOICES[11]]) {
    const option = screen.getByRole('button', { name: CREATURE_NAMES[creature] });
    fireEvent.click(option);
    expect(option).toHaveAttribute('data-shaking');
    const clip = '/sounds/table/en/' + voice + '/preview.mp3';
    expect(select).toHaveBeenLastCalledWith(id);
    expect(play.mock.contexts.at(-1)).toHaveAttribute('src', clip);
    expect(existsSync(path.join(process.cwd(), 'public', clip))).toBe(true);
  }
  expect(play).toHaveBeenCalledTimes(13);
  expect(new Set(play.mock.contexts).size).toBe(1);
  view.unmount();
  expect(pause).toHaveBeenCalledTimes(1);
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

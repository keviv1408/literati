/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from '@testing-library/react';
import VolumeSlider from '@/components/VolumeSlider';
import { isMuted, setMuted } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';

beforeEach(() => {
  soundManager.setVolume(0.7);
  setMuted(false);
});

it('sets the game volume, shows Off at zero, and turns sound back on when raised', () => {
  render(<VolumeSlider />);
  const slider = screen.getByRole('slider', { name: 'Game volume' });
  expect(slider).toHaveValue('70');
  expect(slider).toHaveAttribute('aria-valuetext', '70%');
  expect(slider).toHaveAttribute('step', '5');

  fireEvent.change(slider, { target: { value: '35' } });
  expect(soundManager.volume).toBe(0.35);
  expect(screen.getByText('35%')).toBeVisible();

  fireEvent.change(slider, { target: { value: '0' } });
  expect(isMuted()).toBe(true);
  expect(slider).toHaveAttribute('aria-valuetext', 'Off');
  expect(screen.getByText('Off')).toBeVisible();

  fireEvent.change(slider, { target: { value: '5' } });
  expect(isMuted()).toBe(false);
  expect(soundManager.volume).toBe(0.05);
});

it('starts at Off for a player who turned sound off before the slider existed', () => {
  setMuted(true);
  render(<VolumeSlider />);
  expect(screen.getByRole('slider', { name: 'Game volume' })).toHaveValue('0');
  expect(screen.getByText('Off')).toBeVisible();
});

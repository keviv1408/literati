import { act, render, screen } from '@testing-library/react';
import VoiceTimeRing from '@/components/VoiceTimeRing';
import { getVoiceBalance } from '@/lib/api';

jest.mock('@/lib/api', () => ({ getVoiceBalance: jest.fn() }));

beforeEach(() => {
  jest.useFakeTimers();
  jest.mocked(getVoiceBalance).mockReset();
});

afterEach(() => jest.useRealTimers());

it('counts only connected seconds across joins and reconciles overlapping provider updates', async () => {
  const getBalance = jest.mocked(getVoiceBalance);
  getBalance.mockResolvedValueOnce({ remainingSeconds: 1810, totalSeconds: 3600 })
    .mockResolvedValue({ remainingSeconds: 1752, totalSeconds: 3600 });
  const props = { token: 'member', descriptionId: 'balance' };
  const view = render(<VoiceTimeRing {...props} connected={false} />);
  await act(() => jest.advanceTimersByTimeAsync(3000));
  const ring = screen.getByRole('meter');
  expect(ring).toHaveAttribute('aria-valuenow', '1810');
  expect(ring).toHaveClass('text-emerald-400');
  view.rerender(<VoiceTimeRing {...props} connected />);
  await act(() => jest.advanceTimersByTimeAsync(10_000));
  expect(ring).toHaveAttribute('aria-valuenow', '1800');
  expect(ring).toHaveClass('text-orange-400');
  expect(ring.querySelector('[stroke-dasharray]')).toHaveAttribute('stroke-dashoffset', '50');
  await act(() => jest.advanceTimersByTimeAsync(47_000));
  expect(getBalance).toHaveBeenCalledTimes(2);
  expect(ring).toHaveAttribute('aria-valuenow', '1752');
  await act(() => jest.advanceTimersByTimeAsync(1000));
  expect(ring).toHaveAttribute('aria-valuenow', '1751');
  view.rerender(<VoiceTimeRing {...props} connected={false} />);
  await act(() => jest.advanceTimersByTimeAsync(8000));
  expect(ring).toHaveAttribute('aria-valuenow', '1751');
  view.rerender(<VoiceTimeRing {...props} connected />);
  await act(() => jest.advanceTimersByTimeAsync(3000));
  expect(ring).toHaveAttribute('aria-valuenow', '1748');
});

it('turns red at 20 percent and empties without exceeding the personal allowance', async () => {
  jest.mocked(getVoiceBalance).mockResolvedValue({ remainingSeconds: 3, totalSeconds: 10 });
  render(<VoiceTimeRing token="member" connected descriptionId="balance" />);
  await act(() => jest.advanceTimersByTimeAsync(1));
  const ring = screen.getByRole('meter');
  expect(ring).toHaveClass('text-orange-400');
  await act(() => jest.advanceTimersByTimeAsync(1000));
  expect(ring).toHaveClass('text-red-400');
  expect(ring).toHaveAttribute('aria-valuenow', '2');
  await act(() => jest.advanceTimersByTimeAsync(5000));
  expect(ring).toHaveAttribute('aria-valuenow', '0');
  expect(ring.querySelector('[stroke-dasharray]')).toBeNull();
});

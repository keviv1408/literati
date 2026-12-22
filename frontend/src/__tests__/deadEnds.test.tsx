import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { renderToString } from 'react-dom/server';
import GlobalError from '@/app/global-error';
import AndroidGlobalError from '@/app/global-error.android';
import NotFoundPage from '@/components/NotFoundPage';
import nextConfig from '../../next.config';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('@/lib/analytics', () => ({ trackException: jest.fn() }));

const _reportLink = () => screen.getByRole('link', { name: 'Report a problem' });

it('offers a new try, the way home and a report when the page crashed', () => {
  render(<GlobalError error={new Error('boom')} />, { container: document });
  expect(screen.getByRole('heading', { name: 'Something Went Wrong' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to Home' })).toHaveAttribute('href', '/');
  expect(_reportLink()).toHaveAttribute('href', expect.stringMatching(/^mailto:/));
});

it('has the same crash page in the Android app', () => {
  expect(AndroidGlobalError).toBe(GlobalError);
});

it('leads home from an address that does not exist, and reports that address', () => {
  // One page is built for all of them.
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = renderToString(<NotFoundPage />);
  window.history.replaceState(null, '', '/leaderboard');
  const onRecoverableError = jest.fn();
  render(<NotFoundPage />, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: 'This page could not be found' })).toBeInTheDocument();
  expect(_reportLink()).toHaveAttribute('href', expect.stringContaining(encodeURIComponent('Page: /leaderboard')));
  fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
  expect(mockPush).toHaveBeenCalledWith('/');
});

describe('the offline page', () => {
  const [, script] = /<script>([\s\S]*)<\/script>/.exec(readFileSync(path.join(__dirname, '../../public/offline.html'), 'utf8'))!;

  function _open(onLine: boolean) {
    const reload = jest.fn();
    const addEventListener = jest.fn();
    const setTimeout = jest.fn();
    const window = { addEventListener, location: { reload }, navigator: { onLine }, setTimeout };
    runInNewContext(script, { ...window, window, document: {}, localStorage: { getItem: () => null } });
    return { reload, addEventListener, setTimeout };
  }

  it('goes back to the game by itself once the connection returns', () => {
    const { reload, addEventListener, setTimeout } = _open(false);
    expect(setTimeout).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    addEventListener.mock.calls.find(([type]) => type === 'online')![1]();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('tries again when the phone was online before the network answered', () => {
    const { reload, setTimeout } = _open(true);
    expect(reload).not.toHaveBeenCalled();
    setTimeout.mock.calls[0][0]();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

it('sends the security headers with every page and file', async () => {
  const rules = await nextConfig.headers!();
  expect(rules.find(({ source }) => source === '/:path*')?.headers).toEqual([
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  ]);
});

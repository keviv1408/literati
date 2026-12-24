import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { act, render, screen } from '@testing-library/react';
import { AccountProvider, useAccount } from '@/contexts/AccountContext';
import { loadSafetyAnswer, saveSafetyAnswer } from '@/lib/safetyAnswer';

let mockEmit: (event: AuthChangeEvent, session: Session | null) => void;
jest.mock('next/navigation', () => ({ usePathname: () => '/' }));
jest.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      onAuthStateChange: (listener: typeof mockEmit) => {
        mockEmit = listener;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ single: () => new Promise(() => {}), maybeSingle: () => new Promise(() => {}) }) }) }),
  }),
}));

const MEMBER = { user: { id: 'member' }, access_token: 'token' } as Session;
/** The answer on the device as a guest's screen reads it: while it renders. */
function Answer() {
  const { session } = useAccount();
  return <p>{session ? 'account' : loadSafetyAnswer()?.ageGroup ?? 'not asked yet'}</p>;
}

beforeEach(() => localStorage.clear());

it('asks whoever plays as a guest after a sign-out', () => {
  render(<AccountProvider><Answer /></AccountProvider>);
  act(() => { saveSafetyAnswer('adult'); mockEmit('INITIAL_SESSION', MEMBER); });
  expect(screen.getByText('account')).toBeVisible();
  act(() => mockEmit('SIGNED_OUT', null));
  expect(screen.getByText('not asked yet')).toBeVisible();
});

it('asks also when the session was gone before the app opened', () => {
  saveSafetyAnswer('adult');
  const first = render(<AccountProvider><Answer /></AccountProvider>);
  act(() => mockEmit('INITIAL_SESSION', MEMBER));
  first.unmount();
  render(<AccountProvider><Answer /></AccountProvider>);
  act(() => mockEmit('INITIAL_SESSION', null));
  expect(screen.getByText('not asked yet')).toBeVisible();
});

it('keeps a guest’s answer when the app opens without an account', () => {
  saveSafetyAnswer('adult');
  render(<AccountProvider><Answer /></AccountProvider>);
  act(() => mockEmit('INITIAL_SESSION', null));
  expect(screen.getByText('adult')).toBeVisible();
});

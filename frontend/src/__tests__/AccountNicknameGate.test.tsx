import { fireEvent, render, screen } from '@testing-library/react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useAccountProfile } from '@/contexts/AccountContext';
import AccountNicknameGate from '@/components/AccountNicknameGate';

jest.mock('next/navigation', () => ({ usePathname: jest.fn(), useSearchParams: jest.fn() }));
jest.mock('@/contexts/AccountContext', () => ({ useAccountProfile: jest.fn() }));
jest.mock('@/components/AccountControls', () => () => null);

const profile = { display_name: 'Player-ab12cd34', nickname_suggestion: 'Old nickname', avatar_id: 'avatar-4', default_language: null };
const account = { profile, save: jest.fn(), retry: jest.fn(), failed: false };
const view = <AccountNicknameGate><button>Play</button></AccountNicknameGate>;

beforeEach(() => {
  jest.mocked(usePathname).mockReturnValue('/room/ABC123');
  jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as ReturnType<typeof useSearchParams>);
  jest.mocked(useAccountProfile).mockReturnValue(account);
});

it('waits for the signed-in profile and keeps the invite pending until the nickname saves', async () => {
  jest.mocked(useAccountProfile).mockReturnValueOnce({ ...account, profile: null });
  const app = render(view);
  expect(screen.queryByText('Play')).toBeNull();
  app.rerender(<AccountNicknameGate><button>Play</button></AccountNicknameGate>);
  const field = screen.getByRole('textbox', { name: 'Your public nickname' });
  expect(field).toHaveValue('Old nickname');
  fireEvent.change(field, { target: { value: ' New Nick ' } });
  account.save.mockRejectedValueOnce(Error('temporary'));
  fireEvent.click(screen.getByRole('button', { name: 'Use this nickname' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save');
  expect(account.save).toHaveBeenCalledWith({ display_name: 'New Nick' });
  expect(screen.queryByText('Play')).toBeNull();

  jest.mocked(useAccountProfile).mockReturnValue({ ...account, profile: { ...profile, display_name: 'New Nick', nickname_suggestion: null } });
  app.rerender(<AccountNicknameGate><button>Play</button></AccountNicknameGate>);
  expect(screen.getByText('Play')).toBeVisible();
});

it('keeps guest play available without a profile', () => {
  jest.mocked(useAccountProfile).mockReturnValue(null);
  render(view);
  expect(screen.getByText('Play')).toBeVisible();
});

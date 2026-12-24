import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import NamePicker from '@/components/safety/NamePicker';
import { getSuggestedNames } from '@/lib/safetyApi';

jest.mock('@/lib/safetyApi', () => ({
  ...jest.requireActual('@/lib/safetyApi'),
  getSuggestedNames: jest.fn(),
}));
const mockNames = jest.mocked(getSuggestedNames);
const _another = () => fireEvent.click(screen.getByRole('button', { name: 'Another one' }));

beforeEach(() => { mockNames.mockReset(); });

it('offers one name after the other and asks for more when they run out', async () => {
  mockNames.mockResolvedValueOnce(['Quiet Otter 41', 'Brave Fox 12']).mockResolvedValueOnce(['Calm Heron 77']);
  const onPick = jest.fn();
  render(<NamePicker onPick={onPick} />);
  expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  _another();
  expect(screen.getByText('Brave Fox 12')).toBeVisible();
  expect(mockNames).toHaveBeenCalledTimes(1);
  _another();
  expect(await screen.findByText('Calm Heron 77')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Use this name' }));
  await waitFor(() => expect(onPick).toHaveBeenCalledWith('Calm Heron 77'));
});

it('says when no name arrived, and "Another one" tries again', async () => {
  mockNames.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(['Quiet Otter 41']);
  render(<NamePicker onPick={jest.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't get a name. Try again.");
  expect(screen.getByRole('button', { name: 'Use this name' })).toBeDisabled();
  _another();
  expect(await screen.findByText('Quiet Otter 41')).toBeVisible();
});

it('says when the name could not be saved', async () => {
  mockNames.mockResolvedValue(['Quiet Otter 41']);
  render(<NamePicker onPick={jest.fn().mockRejectedValue(new Error('offline'))} />);
  await screen.findByText('Quiet Otter 41');
  fireEvent.click(screen.getByRole('button', { name: 'Use this name' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save your changes. Try again.');
});

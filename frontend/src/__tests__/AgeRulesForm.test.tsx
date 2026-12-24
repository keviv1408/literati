import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AgeRulesForm from '@/components/safety/AgeRulesForm';

const _age = () => screen.getByLabelText('How old are you?');
const _agree = () => screen.getByRole('button', { name: 'I agree' });

it.each(['', '0', '121', 'abc', '12.5', '-3', '1e1', '999'])('keeps "I agree" off for %j', value => {
  render(<AgeRulesForm onAnswer={jest.fn()} />);
  fireEvent.change(_age(), { target: { value } });
  expect(_agree()).toBeDisabled();
});

it.each([['12', 'under_13'], ['13', '13_to_17'], ['17', '13_to_17'], ['18', 'adult'], ['120', 'adult'], ['１２', 'under_13'], ['３０', 'adult']])(
  'turns %s into the group %s and hands on nothing else', async (value, group) => {
    const onAnswer = jest.fn().mockResolvedValue(undefined);
    render(<AgeRulesForm onAnswer={onAnswer} />);
    fireEvent.change(_age(), { target: { value } });
    fireEvent.click(_agree());
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
    expect(onAnswer.mock.calls[0]).toEqual([group]);
  });

it('shows the four rules, and starts with an empty field', () => {
  render(<AgeRulesForm onAnswer={jest.fn()} />);
  expect(_age()).toHaveValue('');
  expect(_age()).not.toHaveAttribute('name');
  expect(screen.getAllByRole('listitem')).toHaveLength(4);
});

it.each([
  ['a new tab on the web', undefined, ''],
  ['the phone\'s browser from the app', 'android', 'https://literationline.com'],
])('opens the rules in %s, so the typed age stays', (_where, target, site) => {
  const env = jest.replaceProperty(process, 'env', { ...process.env, NEXT_PUBLIC_BUILD_TARGET: target });
  render(<AgeRulesForm onAnswer={jest.fn()} />);
  env.restore();
  for (const [name, path] of [['Terms', '/terms.html'], ['Community rules', '/terms.html#community-rules'], ['Privacy', '/privacy.html']]) {
    const link = screen.getByRole('link', { name });
    expect(link).toHaveAttribute('href', site + path);
    expect(link).toHaveAttribute('target', '_blank');
  }
});

it('says when the answer could not be saved and lets the player try again', async () => {
  render(<AgeRulesForm onAnswer={jest.fn().mockRejectedValue(new Error('offline'))} />);
  fireEvent.change(_age(), { target: { value: '30' } });
  fireEvent.click(_agree());
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.");
  expect(_agree()).toBeEnabled();
});

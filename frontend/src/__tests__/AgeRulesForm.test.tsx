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

it('shows the four rules and the three links, and starts with an empty field', () => {
  render(<AgeRulesForm onAnswer={jest.fn()} />);
  expect(_age()).toHaveValue('');
  expect(_age()).not.toHaveAttribute('name');
  expect(screen.getAllByRole('listitem')).toHaveLength(4);
  expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms.html');
  expect(screen.getByRole('link', { name: 'Community rules' })).toHaveAttribute('href', '/terms.html#community-rules');
  expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy.html');
});

it('says when the answer could not be saved and lets the player try again', async () => {
  render(<AgeRulesForm onAnswer={jest.fn().mockRejectedValue(new Error('offline'))} />);
  fireEvent.change(_age(), { target: { value: '30' } });
  fireEvent.click(_agree());
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.");
  expect(_agree()).toBeEnabled();
});

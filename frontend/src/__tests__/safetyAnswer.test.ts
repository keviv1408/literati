import { ageGroupOf, forgetSafetyAnswer, isRefusedOnDevice, loadSafetyAnswer, saveSafetyAnswer } from '@/lib/safetyAnswer';
import { getCachedToken, saveToken } from '@/lib/backendSession';

const _DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => { localStorage.clear(); jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

it.each([
  [12, 'under_13'], [13, '13_to_17'], [17, '13_to_17'], [18, 'adult'],
] as const)('puts age %i in the group %s', (age, group) => {
  expect(ageGroupOf(age)).toBe(group);
});

it.each(['13_to_17', 'adult'] as const)('keeps the answer %s with the rules version and the time', group => {
  saveSafetyAnswer(group);
  expect(loadSafetyAnswer()).toEqual({ ageGroup: group, rulesVersion: 1, answeredAt: Date.now() });
  expect(isRefusedOnDevice()).toBe(false);
});

it('keeps only a stop time for a child, and forgets it after 24 hours', () => {
  saveSafetyAnswer('adult');
  saveSafetyAnswer('under_13');
  expect(Object.keys(JSON.parse(localStorage.getItem('literati_safety')!))).toEqual(['refusedUntil']);
  expect(loadSafetyAnswer()).toBeNull();
  jest.advanceTimersByTime(_DAY_MS - 1);
  expect(isRefusedOnDevice()).toBe(true);
  jest.advanceTimersByTime(1);
  expect(isRefusedOnDevice()).toBe(false);
  expect(loadSafetyAnswer()).toBeNull();
});

it('asks a teenager again after 365 days and an adult only for new rules', () => {
  saveSafetyAnswer('13_to_17');
  jest.advanceTimersByTime(365 * _DAY_MS - 1);
  expect(loadSafetyAnswer()?.ageGroup).toBe('13_to_17');
  jest.advanceTimersByTime(1);
  expect(loadSafetyAnswer()).toBeNull();

  saveSafetyAnswer('adult');
  jest.advanceTimersByTime(800 * _DAY_MS);
  expect(loadSafetyAnswer()?.ageGroup).toBe('adult');
  localStorage.setItem('literati_safety', JSON.stringify({ ageGroup: 'adult', rulesVersion: 0, answeredAt: Date.now() }));
  expect(loadSafetyAnswer()).toBeNull();
});

it.each(['', '{', '[]', '{"ageGroup":"under_13","rulesVersion":1,"answeredAt":1}', '{"ageGroup":"adult"}'])(
  'treats the stored value %j as no answer', value => {
    localStorage.setItem('literati_safety', value);
    expect(loadSafetyAnswer()).toBeNull();
    expect(isRefusedOnDevice()).toBe(false);
  });

it('drops the guest token that was issued before the answer', () => {
  saveToken('old', Date.now() + _DAY_MS, 'Ada', 'key');
  saveSafetyAnswer('adult');
  expect(getCachedToken('Ada', 'key')).toBeNull();
});

it('forgets the answer and the guest token that carries it', () => {
  saveSafetyAnswer('adult');
  saveToken('adult-token', Date.now() + _DAY_MS, 'Ada', 'key');
  forgetSafetyAnswer();
  expect(loadSafetyAnswer()).toBeNull();
  expect(getCachedToken('Ada', 'key')).toBeNull();
});

it('does not forget that a child has to wait', () => {
  saveSafetyAnswer('under_13');
  forgetSafetyAnswer();
  expect(isRefusedOnDevice()).toBe(true);
});

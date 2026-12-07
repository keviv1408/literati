import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { setMuted } from '@/lib/audio';
import { i18n } from '@/lib/i18n';
import { soundManager } from '@/lib/soundManager';

const construct = jest.spyOn(window, 'Audio');
const createAudio = () => ({
  play: jest.fn().mockResolvedValue(undefined), pause: jest.fn(), volume: 1,
});

afterEach(async () => {
  stopLegendaryVoice('preview');
  stopLegendaryVoice('unlock');
  await i18n.changeLanguage('en');
  setMuted(false);
  soundManager.setVolume(1);
  construct.mockClear();
});
afterAll(() => construct.mockRestore());

it('stops an introduction when a greeting starts and follows current audio settings', () => {
  const intro = createAudio();
  const greeting = createAudio();
  construct.mockImplementationOnce(() => intro as unknown as HTMLAudioElement);
  construct.mockImplementationOnce(() => greeting as unknown as HTMLAudioElement);
  soundManager.setVolume(0.6);
  playLegendaryVoice('mango', 'unlock');
  expect(intro.volume).toBe(0.6);
  expect(intro.play).toHaveBeenCalledTimes(1);
  playLegendaryVoice('sly', 'preview');
  expect(intro.pause).toHaveBeenCalledTimes(1);
  soundManager.setVolume(0.2);
  expect(greeting.volume).toBe(0.2);
  stopLegendaryVoice('unlock');
  expect(greeting.pause).not.toHaveBeenCalled();
  setMuted(true);
  expect(greeting.pause).toHaveBeenCalledTimes(1);
  playLegendaryVoice('mango', 'preview');
  expect(construct.mock.calls).toEqual([['/sounds/table/en/mango/unlock.mp3'], ['/sounds/table/en/sly/preview.mp3']]);
});

it('drops a browser-blocked unlock and allows an explicit replay of the greeting', async () => {
  const blocked = createAudio();
  blocked.play.mockRejectedValue(new DOMException('Blocked', 'NotAllowedError'));
  construct.mockImplementationOnce(() => blocked as unknown as HTMLAudioElement);
  playLegendaryVoice('mango', 'unlock');
  await Promise.resolve();
  expect(blocked.pause).toHaveBeenCalledTimes(1);
  const replay = createAudio();
  construct.mockImplementationOnce(() => replay as unknown as HTMLAudioElement);
  playLegendaryVoice('mango', 'preview');
  expect(replay.play).toHaveBeenCalledTimes(1);
  await i18n.changeLanguage('fr');
  expect(replay.pause).toHaveBeenCalledTimes(1);
  playLegendaryVoice('mango', 'preview');
  expect(construct).toHaveBeenCalledTimes(2);
});

import { i18n } from '@/lib/i18n';
import { AUDIO_SETTINGS_CHANGED, isMuted } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import { tableVoiceUrl, type LegendaryVoice } from './tableVoice';

type RewardClip = 'preview' | 'unlock';
let playing: { clip: RewardClip; stop: () => void } | undefined;

export function stopLegendaryVoice(clip: RewardClip) {
  if (playing?.clip === clip) playing.stop();
}

export function playLegendaryVoice(creature: LegendaryVoice, clip: RewardClip) {
  playing?.stop();
  if (document.hidden || i18n.resolvedLanguage !== 'en' || isMuted() || !soundManager.volume) return;
  const audio = new Audio(tableVoiceUrl('en', `${creature}/${clip}`));

  function stop() {
    if (playing?.stop !== stop) return;
    playing = undefined;
    audio.pause();
    window.removeEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
    document.removeEventListener('visibilitychange', stop);
    i18n.off('languageChanged', stop);
  }
  function updateVolume() {
    if (isMuted() || !soundManager.volume) stop();
    else audio.volume = soundManager.volume;
  }

  playing = { clip, stop };
  updateVolume();
  window.addEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
  document.addEventListener('visibilitychange', stop);
  i18n.on('languageChanged', stop);
  audio.onended = audio.onerror = stop;
  void audio.play()?.catch(stop);
}

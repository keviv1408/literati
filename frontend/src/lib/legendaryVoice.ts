import type { CreatureKind } from '@/components/creatures/kind';
import { i18n, resolveLanguage, t, type Language } from '@/lib/i18n';
import { AUDIO_SETTINGS_CHANGED, isMuted } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import englishIntros from '@/locales/en-avatar-intros.json';
import { hasLegendaryVoice, tableVoiceUrl, voiceFolder, type LegendaryVoice } from './tableVoice';

type RewardClip = 'preview' | 'unlock';
let playing: { clip: RewardClip; stop: () => void } | undefined;

export function stopLegendaryVoice(clip: RewardClip) {
  if (playing?.clip === clip) playing.stop();
}

export function playLegendaryVoice(creature: LegendaryVoice, clip: RewardClip) {
  const url = i18n.resolvedLanguage === 'en' ? tableVoiceUrl('en', `${creature}/${clip}`) : undefined;
  return _play(clip, url);
}

export function avatarPreviewCaption(creature: CreatureKind, language: Language) {
  if (hasLegendaryVoice(creature)) return t(`rewards.${creature}.preview`);
  if (language === 'en') return englishIntros[creature];
}

export function playAvatarPreview(creature: CreatureKind) {
  if (hasLegendaryVoice(creature)) return playLegendaryVoice(creature, 'preview');
  const language = resolveLanguage(i18n.resolvedLanguage);
  const folder = voiceFolder(language, creature);
  const clip = language === 'en' ? 'intro' : 'preview';
  return _play('preview', tableVoiceUrl(language, `${folder}/${clip}`));
}

function _play(clip: RewardClip, url: string | undefined) {
  playing?.stop();
  if (!url || document.hidden || isMuted() || !soundManager.volume) return;
  const audio = new Audio(url);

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
  return stop;
}

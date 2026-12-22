'use client';

import { useAudio } from '@/hooks/useAudio';
import { t } from '@/lib/i18n';

export default function VolumeSlider({ className }: { className?: string }) {
  const { volume, setVolume } = useAudio();
  const percent = Math.round(volume * 100);
  const level = percent ? `${percent}%` : t('sound.off');
  return (
    <label className={className}>
      <span className="flex">{t('sound.volume')}<span className="menu-value">{level}</span></span>
      <input type="range" min={0} max={100} step={5} value={percent} className="block h-7 w-full outline-offset-0!"
        onChange={event => setVolume(Number(event.target.value) / 100)}
        aria-label={t('sound.volume')} aria-valuetext={level} data-testid="volume-slider" />
    </label>
  );
}

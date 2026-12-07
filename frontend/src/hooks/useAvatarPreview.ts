import { useEffect, useRef } from 'react';
import type { CreatureKind } from '@/components/creatures/kind';
import { playAvatarPreview } from '@/lib/legendaryVoice';
import type { StoryIntroduction } from '@/lib/storyPortraits';

export function useAvatarPreview() {
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);

  return (creature?: CreatureKind, take?: StoryIntroduction) => {
    stop.current?.();
    stop.current = creature ? playAvatarPreview(creature, take) : undefined;
  };
}

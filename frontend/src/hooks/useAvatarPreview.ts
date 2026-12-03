import { useEffect, useRef } from 'react';
import type { CreatureKind } from '@/components/creatures/kind';
import { playAvatarPreview } from '@/lib/legendaryVoice';

export function useAvatarPreview() {
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);

  return (creature?: CreatureKind) => {
    stop.current?.();
    stop.current = creature ? playAvatarPreview(creature) : undefined;
  };
}

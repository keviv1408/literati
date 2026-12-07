'use client';

import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import type { AskDeniedCueState, CardFlightState } from '@/hooks/useAskResultAnimations';
import CardFlightAnimation, { FLIGHT_DURATION_MS } from '../CardFlightAnimation';
import type { createRetrievalScene } from './retrievalScene';
import { isCreatureKind } from './kind';
import AskDeniedAnimation from '../AskDeniedAnimation';
import { playStoryPickup } from './storyPickup';

const DENIED_SHAKE_MS = 1250;

export default function TableCardTransfer({ flight, denial, onComplete, onReady }: {
  flight: CardFlightState | null;
  denial?: AskDeniedCueState | null;
  onComplete: () => void;
  onReady?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const factoryRef = useRef<typeof createRetrievalScene | null>(null);
  const sceneRef = useRef<ReturnType<typeof createRetrievalScene>>(null);
  const activeSceneFlight = useRef<CardFlightState | null>(null);
  const finish = useEffectEvent(onComplete);
  const ready = useEffectEvent(() => onReady?.());

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.parentElement?.querySelector('.game-table[data-story-seats]') ||
        !window.WebGL2RenderingContext || !window.ResizeObserver) {
      ready();
      return;
    }
    let cancelled = false;
    import('./retrievalScene').then(({ createRetrievalScene }) => {
      if (cancelled) return;
      factoryRef.current = createRetrievalScene;
      const avatars = canvas.parentElement?.querySelectorAll<HTMLElement>('.speech-avatar[data-creature]:not([data-story-portrait])');
      if (avatars?.length && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const scene = createRetrievalScene(canvas);
        sceneRef.current = scene;
        scene?.warm(new Set(Array.from(avatars, avatar => avatar.dataset.creature).filter(isCreatureKind)));
      }
      ready();
    }).catch(() => {
      if (!cancelled) ready();
    });
    return () => {
      cancelled = true;
      factoryRef.current = null;
      sceneRef.current?.dispose();
      sceneRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    activeSceneFlight.current = null;
    const canvas = canvasRef.current;
    const card = cardRef.current;
    if ((!flight && !denial) || !canvas || !window.matchMedia) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (motion.matches) return;
    if (flight && card) {
      const portrait = canvas.parentElement?.querySelector<HTMLElement>(
        `[data-player-id="${CSS.escape(flight.askerId)}"] .speech-avatar[data-story-portrait]`,
      );
      const kind = portrait?.dataset.creature;
      if (portrait && isCreatureKind(kind)) {
        return playStoryPickup(kind, portrait, card, flight, flight.durationMs ?? FLIGHT_DURATION_MS, motion);
      }
    }
    if (!factoryRef.current) return;
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    function findSeat(playerId: string) {
      const avatar = canvas?.parentElement?.querySelector<HTMLElement>(
        `[data-player-id="${CSS.escape(playerId)}"] .speech-avatar[data-creature]:not([data-story-portrait])`,
      );
      const kind = avatar?.dataset.creature;
      if (!avatar || !isCreatureKind(kind)) return;
      const rect = avatar.getBoundingClientRect();
      if (!rect.width) return;
      return { avatar, kind, seat: {
        x: rect.left - bounds.left + rect.width / 2,
        y: rect.top - bounds.top + rect.height / 2,
        size: rect.width,
      } };
    }
    let cancelled = false;
    if (denial) {
      const giver = findSeat(denial.targetId);
      const asker = findSeat(denial.askerId);
      if (!giver || !asker) return;
      const scene = sceneRef.current ??= factoryRef.current(canvas);
      if (!scene) return;
      giver.avatar.dataset.denialRole = 'giver';
      asker.avatar.dataset.denialRole = 'asker';
      scene.deny([{ ...giver, role: 'giver' }, { ...asker, role: 'asker' }], DENIED_SHAKE_MS, () => {
        delete giver.avatar.dataset.denialRole;
        delete asker.avatar.dataset.denialRole;
      });
    } else if (flight && card) {
      const asker = findSeat(flight.askerId);
      if (!asker) return;
      const scene = sceneRef.current ??= factoryRef.current(canvas);
      if (!scene) return;
      asker.avatar.dataset.retrieving = '';
      card.dataset.retrieving = asker.kind;
      scene.play({
        kind: asker.kind, card, duration: flight.durationMs ?? FLIGHT_DURATION_MS,
        source: { x: flight.fromX, y: flight.fromY }, home: asker.seat,
      }, () => {
        delete asker.avatar.dataset.retrieving;
        delete card.dataset.retrieving;
        if (!cancelled && activeSceneFlight.current === flight) {
          // The fallback animation starts at the giver if the finished card is still visible.
          card.hidden = true;
          finish();
        }
      });
      if (card.hasAttribute('data-retrieving')) activeSceneFlight.current = flight;
    }
    const stop = () => sceneRef.current?.stop();
    const observer = new ResizeObserver(() => {
      const now = canvas.getBoundingClientRect();
      if (Math.abs(now.width - bounds.width) > 1 || Math.abs(now.height - bounds.height) > 1) stop();
    });
    observer.observe(canvas);
    motion.addEventListener('change', stop);
    return () => {
      cancelled = true;
      observer.disconnect();
      motion.removeEventListener('change', stop);
      stop();
      if (card) card.hidden = false;
    };
  }, [flight, denial]);

  return <>
    <canvas ref={canvasRef} className="creature-retrieval" aria-hidden="true" />
    {denial && <AskDeniedAnimation cue={denial} onComplete={onComplete} />}
    {flight && <CardFlightAnimation {...flight} cardRef={cardRef} onComplete={() => {
      if (activeSceneFlight.current !== flight) onComplete();
    }} />}
  </>;
}

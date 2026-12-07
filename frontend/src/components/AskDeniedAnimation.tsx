'use client';

import { useEffect, useEffectEvent, useLayoutEffect, useRef, type CSSProperties } from 'react';
import type { AskDeniedCueState } from '@/hooks/useAskResultAnimations';
import { storyDenialSheet } from '@/lib/storyPortraits';
import { isCreatureKind } from './creatures/kind';
import PlayingCard from './PlayingCard';

const GAP = 6;
const CROSS_OVERHANG = 4;

function _distanceToRect(x: number, y: number, rect: DOMRect) {
  return Math.hypot(Math.max(rect.left - x, 0, x - rect.right), Math.max(rect.top - y, 0, y - rect.bottom));
}

function _overlap(x: number, y: number, width: number, height: number, rect: DOMRect) {
  return Math.max(0, Math.min(x + width, rect.right) - Math.max(x, rect.left)) *
    Math.max(0, Math.min(y + height, rect.bottom) - Math.max(y, rect.top));
}

export default function AskDeniedAnimation({ cue, onComplete }: {
  cue: AskDeniedCueState;
  onComplete: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const finish = useEffectEvent(onComplete);
  useEffect(() => {
    const timer = setTimeout(finish, cue.durationMs);
    return () => clearTimeout(timer);
  }, [cue]);

  useLayoutEffect(() => {
    const avatar = cue.seat.querySelector<HTMLElement>('.speech-avatar[data-story-portrait]');
    const kind = avatar?.dataset.creature;
    if (!avatar || !isCreatureKind(kind)) return;
    const deadline = performance.now() + cue.durationMs;
    const reaction = document.createElement('span');
    reaction.className = 'story-denial';
    reaction.setAttribute('aria-hidden', 'true');
    const strip = new Image();
    strip.alt = '';
    strip.onload = () => {
      const remaining = deadline - performance.now();
      if (remaining < 100) return;
      reaction.style.setProperty('--reaction-duration', `${remaining}ms`);
      reaction.append(strip);
      avatar.append(reaction);
    };
    strip.src = storyDenialSheet(kind);
    return () => {
      strip.onload = null;
      reaction.remove();
    };
  }, [cue]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    const table = cue.seat.closest<HTMLElement>('.game-table-space');
    if (!card || !table) return;

    const position = () => {
      const bounds = table.getBoundingClientRect();
      const seat = cue.seat.getBoundingClientRect();
      const { width, height } = card.getBoundingClientRect();
      if (!width || !height || !seat.width || !seat.height) return;
      const x = seat.left + (seat.width - width) / 2;
      const y = seat.top + (seat.height - height) / 2;
      const row = table.closest('main')?.getBoundingClientRect() ?? bounds;
      const leftGap = Math.max(2, Math.min(GAP, seat.left - width - row.left));
      const rightGap = Math.max(2, Math.min(GAP, row.right - seat.right - width - CROSS_OVERHANG));
      const left = { x: seat.left - leftGap - width, y };
      const right = { x: seat.right + rightGap, y };
      const nearLeft = seat.left + seat.width / 2 < bounds.left + bounds.width / 2;
      const sides = nearLeft ? [left, right] : [right, left];
      const tiles = Array.from(table.querySelectorAll('.game-table-seat [data-player-id]'))
        .filter(tile => tile !== cue.seat);
      const neighbors = tiles.map(tile => tile.getBoundingClientRect());
      const faces = tiles.map(tile => (tile.querySelector('.speech-avatar') ?? tile).getBoundingClientRect());
      const overlays = Array.from(table.querySelectorAll('.asked-card-leaf, [data-placement]'))
        .map(element => element.getBoundingClientRect());
      // Slide along the respondent's edges so even a corner placement stays attached to their seat.
      const candidates = [0, -0.25, 0.25, -0.5, 0.5].flatMap(offset => [
        ...sides.map(side => ({ x: side.x, y: y + offset * seat.height })),
        { x: x + offset * seat.width, y: seat.top - GAP - height },
        { x: x + offset * seat.width, y: seat.bottom + GAP },
      ]);
      const [anchor] = candidates.map(({ x, y }) => {
        const cx = x + width / 2;
        const cy = y + height / 2;
        const targetDistance = _distanceToRect(cx, cy, seat);
        const covered = (rects: DOMRect[]) => rects.reduce((sum, rect) => sum +
          _overlap(x - GAP, y - GAP, width + GAP * 2, height + GAP * 2, rect), 0);
        return {
          x, y, clipped: Math.max(0, row.left - x, x + width + CROSS_OVERHANG - row.right) +
            Math.max(0, bounds.top - y, y + height + CROSS_OVERHANG - bounds.bottom),
          ambiguous: Number(neighbors.some(rect => _distanceToRect(cx, cy, rect) <= targetDistance)),
          faces: covered(faces), tiles: covered(neighbors), overlays: covered(overlays),
        };
      }).sort((a, b) => a.clipped - b.clipped || a.ambiguous - b.ambiguous ||
        a.faces - b.faces || a.tiles - b.tiles || a.overlays - b.overlays);
      card.style.left = `${anchor.x - bounds.left}px`;
      card.style.top = `${anchor.y - bounds.top}px`;
    };

    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    for (const element of [table, cue.seat, card]) observer?.observe(element);
    window.addEventListener('resize', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [cue]);

  return (
    <div ref={cardRef} className="absolute z-[45] w-max pointer-events-none" aria-hidden="true" data-testid="ask-denied-animation">
      <div className="relative denied-card-exit" data-testid="ask-denied-card"
        style={{ '--denial-ms': cue.durationMs + 'ms' } as CSSProperties}>
        <PlayingCard cardId={cue.cardId} size="md" />
        <span data-testid="ask-denied-x"
          className="absolute -bottom-1 -right-1 grid h-5 w-5 place-items-center rounded-full border border-rose-300 bg-rose-800 text-sm font-bold leading-none text-white">
          ×
        </span>
      </div>
    </div>
  );
}

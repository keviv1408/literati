import type { CardFlightState } from '@/hooks/useAskResultAnimations';
import { storyGrabSheet } from '@/lib/storyPortraits';
import { docksideStoryGrabs } from './docksideStoryGrabs';
import type { CreatureKind } from './kind';
import { legendStoryGrabs } from './legendStoryGrabs';
import { createStoryStage, ease, type StoryStage } from './storyStage';
import { workshopStoryGrabs } from './workshopStoryGrabs';

const ACTIONS = {
  ...docksideStoryGrabs, ...workshopStoryGrabs, ...legendStoryGrabs,
} satisfies Record<CreatureKind, (stage: StoryStage) => void>;

export function playStoryPickup(kind: CreatureKind, avatar: HTMLElement, card: HTMLElement,
  flight: CardFlightState, duration: number, motion: MediaQueryList) {
  const layer = card.parentElement!;
  const bounds = layer.getBoundingClientRect();
  const home = avatar.getBoundingClientRect();
  if (!home.width || !bounds.width || !bounds.height || !duration) return;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  canvas.className = 'story-pickup';
  canvas.dataset.creature = kind;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.ceil(bounds.width * dpr);
  canvas.height = Math.ceil(bounds.height * dpr);
  const size = home.width;
  const homeX = home.left - bounds.left + size / 2;
  const homeY = home.top - bounds.top + home.height / 2;
  const facing = flight.fromX >= homeX ? 1 : -1;
  const liftsFromBelow = kind === 'penguin' || kind === 'beetle';
  const pivotX = liftsFromBelow ? 0.5 : facing > 0 ? 0.07 : 0.93;
  const pivotY = liftsFromBelow ? 0.96 : 0.52;
  const edgeX = flight.fromX + (pivotX - 0.5) * card.offsetWidth;
  const edgeY = flight.fromY + (pivotY - 0.5) * card.offsetHeight;
  const target = { x: facing * (edgeX - homeX) / size, y: (edgeY - homeY) / size };
  const sheet = new Image();
  const stage = createStoryStage(ctx, sheet, target, (x, y, angle = 0) => {
    const dx = facing * (x - target.x) * size;
    const dy = (y - target.y) * size;
    card.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotate(${facing * angle}rad)`;
  });
  const due = performance.now() + duration;
  let started = 0;
  let frame = 0;

  function draw(now: number) {
    const t = Math.max(0, Math.min(1, (now - started) / (due - started)));
    const { ctx } = stage;
    stage.t = t;
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.setTransform(facing * size * dpr, 0, 0, size * dpr, homeX * dpr, homeY * dpr);
    ACTIONS[kind](stage);
    ctx.restore();
    const opacity = ease(t, 0, 0.06) * (1 - ease(t, 0.93, 1));
    canvas.style.opacity = String(opacity);
    avatar.style.setProperty('--story-idle', String(1 - opacity));
    card.style.setProperty('--story-card-opacity', String(1 - ease(t, 0.92, 0.99)));
    if (t < 1) frame = requestAnimationFrame(draw);
  }

  function stop() {
    cancelAnimationFrame(frame);
    sheet.onload = sheet.onerror = null;
    canvas.remove();
    delete avatar.dataset.storyAway;
    avatar.style.removeProperty('--story-idle');
    delete card.dataset.retrieving;
    card.style.removeProperty('transform');
    card.style.removeProperty('transform-origin');
    card.style.removeProperty('--story-card-opacity');
  }

  card.dataset.retrieving = 'story';
  card.style.transform = 'none';
  card.style.transformOrigin = `${pivotX * 100}% ${pivotY * 100}%`;
  sheet.onload = () => {
    started = performance.now();
    // A late sheet must leave enough of the server's motion window to show a complete gesture.
    if (due - started < 300) { stop(); return; }
    avatar.dataset.storyAway = '';
    layer.append(canvas);
    draw(started);
  };
  sheet.onerror = stop;
  sheet.src = storyGrabSheet(kind);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    const now = layer.getBoundingClientRect();
    if (Math.abs(now.width - bounds.width) > 1 || Math.abs(now.height - bounds.height) > 1) stop();
  });
  observer?.observe(layer);
  motion.addEventListener('change', stop);
  return () => {
    observer?.disconnect();
    motion.removeEventListener('change', stop);
    stop();
  };
}

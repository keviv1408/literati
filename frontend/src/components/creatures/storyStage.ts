export interface StoryPoint { x: number; y: number }

interface SpriteTransform {
  angle?: number;
  scaleX?: number;
  scaleY?: number;
  opacity?: number;
}

export interface StoryStage {
  ctx: CanvasRenderingContext2D;
  t: number;
  target: StoryPoint;
  sprite(pose: number, x: number, y: number, transform?: SpriteTransform): void;
  slice(pose: number, sx: number, sy: number, sw: number, sh: number,
    x: number, y: number, w: number, h: number): void;
  hold(x: number, y: number, angle?: number): void;
}

export function ease(t: number, start: number, end: number) {
  const u = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return u * u * (3 - 2 * u);
}

export function mix(a: number, b: number, progress: number) {
  return a + (b - a) * progress;
}

export function createStoryStage(ctx: CanvasRenderingContext2D, sheet: HTMLImageElement,
  target: StoryPoint, hold: StoryStage['hold']): StoryStage {
  function slice(pose: number, sx: number, sy: number, sw: number, sh: number,
    x: number, y: number, w: number, h: number) {
    const cell = sheet.naturalHeight;
    ctx.drawImage(sheet, (pose + sx) * cell, sy * cell, sw * cell, sh * cell, x, y, w, h);
  }
  return {
    ctx, target, t: 0, hold, slice,
    sprite(pose, x, y, { angle = 0, scaleX = 1, scaleY = 1, opacity = 1 } = {}) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.scale(scaleX, scaleY);
      ctx.globalAlpha *= opacity;
      slice(pose, 0, 0, 1, 1, -0.5, -0.5, 1, 1);
      ctx.restore();
    },
  };
}

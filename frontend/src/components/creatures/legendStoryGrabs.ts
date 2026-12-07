import { ease, mix, type StoryStage } from './storyStage';

type Point = readonly [x: number, y: number];
type Curve = readonly [start: Point, startControl: Point, endControl: Point, end: Point];
type Cutout = { pose: number; pivot: Point; outline: readonly Point[] };

function _point(a: Point, b: Point, progress: number): Point {
  return [mix(a[0], b[0], progress), mix(a[1], b[1], progress)];
}

function _offset([x, y]: Point, dx: number, dy: number): Point {
  return [x + dx, y + dy];
}

function _direction(a: Point, b: Point) {
  return Math.atan2(b[1] - a[1], b[0] - a[0]);
}

function _rotate([x, y]: Point, angle: number): Point {
  return [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
}

function _spriteAt(stage: StoryStage, pose: number, [x, y]: Point, pivot: Point, angle = 0, opacity = 1) {
  const [dx, dy] = _rotate([0.5 - pivot[0], 0.5 - pivot[1]], angle);
  stage.sprite(pose, x + dx, y + dy, { angle, opacity });
}

function _cutout(stage: StoryStage, { pose, pivot, outline }: Cutout, [x, y]: Point, angle = 0, opacity = 1) {
  const { ctx } = stage;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.translate(-pivot[0], -pivot[1]);
  ctx.globalAlpha *= opacity;
  ctx.beginPath();
  ctx.moveTo(...outline[0]);
  for (const point of outline.slice(1)) ctx.lineTo(...point);
  ctx.closePath();
  ctx.clip();
  stage.slice(pose, 0, 0, 1, 1, 0, 0, 1, 1);
  ctx.restore();
}

function _stroke(ctx: CanvasRenderingContext2D, [start, from, to, end]: Curve, width: number, color: string) {
  ctx.beginPath();
  ctx.moveTo(...start);
  ctx.bezierCurveTo(...from, ...to, ...end);
  ctx.lineCap = 'round';
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function _curvePoint([a, b, c, d]: Curve, t: number): Point {
  const ab = _point(a, b, t);
  const bc = _point(b, c, t);
  const cd = _point(c, d, t);
  return _point(_point(ab, bc, t), _point(bc, cd, t), t);
}

function _lift([a, b, c, d]: Curve, dy: number): Curve {
  return [_offset(a, 0, dy), _offset(b, 0, dy), _offset(c, 0, dy), _offset(d, 0, dy)];
}

function _bend(start: Point, end: Point, along: number, sideways: number): Point {
  const angle = _direction(start, end);
  const [dx, dy] = _rotate([0, sideways], angle);
  return _offset(_point(start, end, along), dx, dy);
}

function _taper(ctx: CanvasRenderingContext2D, curve: Curve, start: number, end: number, color: string) {
  const upper: Point[] = [];
  const lower: Point[] = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    const center = _curvePoint(curve, t);
    const tangent = _direction(_curvePoint(curve, Math.max(0, t - 0.015)), _curvePoint(curve, Math.min(1, t + 0.015)));
    const [dx, dy] = _rotate([0, mix(start, end, t) / 2], tangent);
    upper.push(_offset(center, dx, dy));
    lower.push(_offset(center, -dx, -dy));
  }
  ctx.beginPath();
  ctx.moveTo(...upper[0]);
  for (const point of upper.slice(1)) ctx.lineTo(...point);
  for (const point of lower.reverse()) ctx.lineTo(...point);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function _texture(stage: StoryStage, curve: Curve, [sx, sy, sw, sh]: readonly [number, number, number, number],
  width: number, length: number) {
  const { ctx } = stage;
  const segments = 24;
  const points = Array.from({ length: segments + 1 }, (_, i) => _curvePoint(curve, i / segments));
  let distance = 0;
  for (let i = 1; i < points.length; i++) {
    distance += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  const repeats = Math.max(1, Math.round(distance / length));
  for (let i = 0; i < repeats; i++) {
    const start = _curvePoint(curve, i / repeats);
    const end = _curvePoint(curve, (i + 1) / repeats);
    const span = Math.hypot(end[0] - start[0], end[1] - start[1]);
    ctx.save();
    ctx.translate(...start);
    ctx.rotate(_direction(start, end));
    stage.slice(3, sx, sy, sw, sh, -0.009, -width / 2, span + 0.018, width);
    ctx.restore();
  }
}

const MANGO_BODY: Cutout = {
  pose: 2,
  pivot: [0.5, 0.5],
  outline: [[0.19, 0.19], [0.75, 0.19], [0.75, 0.67], [0.54, 0.71], [0.49, 0.74], [0.49, 0.95],
    [0.28, 0.95], [0.31, 0.77], [0.27, 0.67], [0.23, 0.62], [0.19, 0.60]],
};
const MANGO_OPEN: Cutout = {
  pose: 2,
  pivot: [0.905, 0.535],
  outline: [[0.762, 0.448], [0.94, 0.448], [0.942, 0.711], [0.78, 0.728], [0.737, 0.714], [0.77, 0.668]],
};
const MANGO_CLOSED: Cutout = {
  pose: 3,
  pivot: [0.767, 0.68],
  outline: [[0.742, 0.542], [0.981, 0.542], [0.981, 0.792], [0.728, 0.80], [0.751, 0.742], [0.723, 0.68]],
};

function _mango(stage: StoryStage) {
  const { t, ctx, target } = stage;
  const planted = ease(t, 0.03, 0.16);
  const open = ease(t, 0.16, 0.48);
  const tuck = ease(t, 0.57, 0.9);
  const root: Point = [-0.146, 0.245];
  const card: Point = [target.x, target.y];
  const tucked: Point = [0.047, 0.093];
  const ready: Point = [-0.20, 0.21];
  const sweep = Math.sin(Math.PI * open) * 0.14;
  const reach = _offset(_point(ready, card, open), 0, sweep);
  const tip = _point(reach, tucked, tuck);
  const arc = _direction(root, tip);
  const angle = Math.max(-0.35, Math.min(0.35, arc * 0.22));
  const curling = ease(t, 0.446, 0.48);
  const carried = ease(t, 0.8, 0.95);
  const readyPose = t < 0.08 ? 0 : 1;

  if (planted < 1) _spriteAt(stage, readyPose, root, readyPose === 0 ? [0.36, 0.75] : [0.39, 0.75], 0, 1 - planted);
  if (carried > 0) _spriteAt(stage, 4, tucked, [0.547, 0.593], 0, carried);
  ctx.save();
  ctx.globalAlpha *= planted * (1 - carried);
  const hookJoint = _offset(tip, ..._rotate(_point([-0.119, 0.174], [-0.02, 0.083], curling), angle));
  const distance = Math.hypot(hookJoint[0] - root[0], hookJoint[1] - root[1]);
  const curveWidth = Math.min(0.92, 0.47 * distance);
  const tail: Curve = [root, _bend(root, hookJoint, 0.21, curveWidth), _bend(root, hookJoint, 0.82, -curveWidth * 0.9), hookJoint];
  _taper(ctx, tail, 0.091, 0.046, '#793716');
  _taper(ctx, tail, 0.074, 0.035, '#af5520');
  ctx.save();
  ctx.globalAlpha *= 0.76;
  _texture(stage, tail, [0.632, 0.751, 0.052, 0.036], 0.029, 0.067);
  ctx.restore();
  _stroke(ctx, _lift(tail, -0.014), 0.009, 'rgba(235, 156, 88, .45)');
  _cutout(stage, MANGO_BODY, [0, 0]);
  _cutout(stage, MANGO_OPEN, tip, angle, 1 - curling);
  _cutout(stage, MANGO_CLOSED, tip, angle, curling);
  ctx.restore();

  if (t >= 0.48) stage.hold(...tip, mix(angle, -0.12, tuck));
}

const SIR_BODY: Cutout = {
  pose: 3,
  pivot: [0.5, 0.5],
  outline: [[0.035, 0.595], [0.27, 0.594], [0.31, 0.629], [0.32, 0.652], [0.42, 0.676],
    [0.43, 0.944], [0.035, 0.944]],
};
const SIR_HEADS: readonly Cutout[] = [
  { pose: 0, pivot: [0.449, 0.34], outline: [[0.146, 0.178], [0.478, 0.178], [0.477, 0.39], [0.357, 0.405], [0.267, 0.405], [0.257, 0.351], [0.146, 0.326]] },
  { pose: 1, pivot: [0.732, 0.521], outline: [[0.416, 0.311], [0.756, 0.311], [0.755, 0.574], [0.536, 0.562], [0.428, 0.535]] },
  { pose: 2, pivot: [0.802, 0.506], outline: [[0.486, 0.315], [0.831, 0.315], [0.831, 0.567], [0.605, 0.573], [0.528, 0.518], [0.49, 0.481]] },
  { pose: 3, pivot: [0.946, 0.589], outline: [[0.608, 0.411], [0.970, 0.411], [0.970, 0.638], [0.708, 0.657], [0.694, 0.578], [0.608, 0.567]] },
  { pose: 4, pivot: [0.609, 0.375], outline: [[0.285, 0.201], [0.633, 0.201], [0.633, 0.431], [0.408, 0.445], [0.344, 0.413], [0.285, 0.356]] },
];
const SIR_JOINS: readonly Point[] = [[-0.159, 0.046], [-0.196, -0.005], [-0.195, 0.017], [-0.218, 0.018], [-0.21, 0.04]];

function _spottedNeck(stage: StoryStage, curve: Curve) {
  const { ctx } = stage;
  _stroke(ctx, curve, 0.13, '#92551d');
  _stroke(ctx, _lift(curve, -0.008), 0.114, '#d89a4a');
  _texture(stage, curve, [0.462, 0.601, 0.103, 0.037], 0.081, 0.134);
}

function _sirStretchalot(stage: StoryStage) {
  const { t, target, ctx } = stage;
  const focus = ease(t, 0.08, 0.23);
  const stretch = ease(t, 0.21, 0.52);
  const retract = ease(t, 0.62, 0.92);
  const bodyX = 0.233;
  const roots: Point = [-0.01, 0.163];
  const standing: Point = [0.245, -0.22];
  const tucked: Point = [0.33, -0.174];
  const mouth = _point(_point(_point(standing, [0.354, -0.168], focus), [target.x, target.y], stretch), tucked, retract);
  const look = Math.max(-0.28, Math.min(0.28, Math.atan2(target.y - 0.06, Math.max(0.05, target.x))));
  const angle = look * stretch * (1 - retract) - 0.075 * retract;
  const head = t < 0.14 ? 0 : t < 0.27 ? 1 : t < 0.51 ? 2 : t < 0.76 ? 3 : 4;
  const neck = _offset(mouth, ..._rotate(SIR_JOINS[head], angle));
  const curl = mix(0.21, 0.09, stretch * (1 - retract));
  const down = Math.max(0, neck[1] - roots[1]);
  const downReach = Math.min(0.65, down * 0.62);
  const curve: Curve = [roots, _offset(roots, 0.028 + downReach, -curl), _offset(neck, downReach - curl, 0.025), neck];

  ctx.save();
  _spottedNeck(stage, curve);
  ctx.restore();
  _cutout(stage, SIR_BODY, [bodyX, 0]);
  _cutout(stage, SIR_HEADS[head], mouth, angle);
  if (t >= 0.52) stage.hold(...mouth, mix(0, -0.16, retract));
}

const HUE_PAD: Cutout = {
  pose: 3,
  pivot: [0.950, 0.680],
  outline: [[0.925, 0.616], [0.972, 0.621], [0.972, 0.736], [0.925, 0.734], [0.903, 0.691], [0.904, 0.663]],
};

function _agentHue(stage: StoryStage) {
  const { t, target, ctx } = stage;
  const scout = ease(t, 0.08, 0.21);
  const lunge = ease(t, 0.27, 0.42);
  const recoil = ease(t, 0.51, 0.75);
  const rest = ease(t, 0.77, 0.88);
  const x = 0.09 * lunge * (1 - recoil);
  const y = -0.042 * scout * (1 - recoil);
  const aiming = t < 0.4 ? 2 : 3;
  const mouthX = aiming === 2 ? 0.679 : 0.655;
  const mouth: Point = [x + (aiming === 2 ? 0.109 : 0.091), y + 0.178];
  const tip = _point(_point(mouth, [target.x, target.y], ease(t, 0.34, 0.43)), [0.205, 0.209], recoil);

  if (t < 0.17) {
    stage.sprite(0, 0, 0);
  } else if (t < 0.27) {
    stage.sprite(1, 0, y * 0.45);
  } else {
    ctx.save();
    ctx.globalAlpha *= 1 - rest;
    stage.slice(aiming, 0, 0, mouthX, 1, x - 0.5, y - 0.5, mouthX, 1);
    ctx.restore();
  }
  if (rest > 0) stage.sprite(4, 0, 0, { opacity: rest });
  if (t >= 0.34 && rest < 1) {
    const angle = _direction(mouth, tip);
    const tongue: Curve = [mouth, _point(mouth, tip, 0.32), _point(mouth, tip, 0.7), tip];
    ctx.save();
    ctx.globalAlpha *= 1 - rest;
    _stroke(ctx, tongue, 0.025, '#ad4b43');
    _stroke(ctx, _lift(tongue, -0.004), 0.014, '#e57f72');
    _cutout(stage, HUE_PAD, tip, angle, ease(t, 0.34, 0.37));
    ctx.restore();
  }

  if (t >= 0.43) stage.hold(...tip, -0.2 * recoil);
}

const SLY_COIL: Cutout = {
  pose: 3,
  pivot: [0.5, 0.5],
  outline: [[0.2, 0.53], [0.63, 0.53], [0.636, 0.656], [0.565, 0.676], [0.563, 0.949], [0.2, 0.949]],
};
const SLY_JAWS: readonly Cutout[] = [
  { pose: 2, pivot: [0.822, 0.503], outline: [[0.60, 0.437], [0.845, 0.437], [0.845, 0.635], [0.63, 0.635], [0.59, 0.61]] },
  { pose: 3, pivot: [0.949, 0.585], outline: [[0.687, 0.492], [0.963, 0.492], [0.963, 0.657], [0.704, 0.663], [0.685, 0.631]] },
];

function _sly(stage: StoryStage) {
  const { t, ctx, target } = stage;
  const creep = ease(t, 0.13, 0.27);
  const spring = ease(t, 0.30, 0.50);
  const reel = ease(t, 0.58, 0.92);
  const separate = ease(t, 0.21, 0.33);
  const recover = ease(t, 0.81, 0.96);
  const creepX = 0.09 + 0.168 * creep * (1 - reel);
  const creepY = Math.max(-0.082, Math.min(0.082, target.y * 0.09)) * creep * (1 - reel);
  const mouth = _point(_point([0.103 + creepX, 0.198 + creepY], [target.x, target.y], spring), [0.089, -0.007], reel);
  const head = t < 0.48 ? 0 : 1;
  const angle = -0.22 * (1 - spring) + 0.18 * reel;
  const jawJoint = _offset(mouth, ..._rotate(head === 0 ? [-0.191, 0.068] : [-0.224, 0.036], angle));
  const scarf: Point = [0.066 + creepX, 0.142 + creepY];
  const distance = Math.hypot(jawJoint[0] - scarf[0], jawJoint[1] - scarf[1]);
  const curveWidth = Math.min(0.78, 0.42 * distance);
  const neck: Curve = [scarf, _bend(scarf, jawJoint, 0.24, curveWidth), _bend(scarf, jawJoint, 0.80, -curveWidth), jawJoint];

  if (separate < 1) {
    stage.sprite(t < 0.12 ? 0 : 1, creepX, creepY, { opacity: 1 - separate });
  }
  if (recover > 0) _spriteAt(stage, 4, mouth, [0.589, 0.493], 0, recover);

  ctx.save();
  ctx.globalAlpha *= separate * (1 - recover);
  _stroke(ctx, neck, 0.093, '#45654a');
  _stroke(ctx, neck, 0.074, '#94a258');
  _stroke(ctx, _lift(neck, -0.011), 0.058, '#3f815f');
  _texture(stage, _lift(neck, -0.009), [0.643, 0.588, 0.055, 0.028], 0.044, 0.073);
  _cutout(stage, SLY_COIL, [creepX, creepY]);
  _cutout(stage, SLY_JAWS[head], mouth, angle);
  ctx.restore();

  if (t >= 0.50) stage.hold(...mouth, -0.26 * Math.sin(Math.PI * reel));
}

const TRAY_DIP: Point = [0.699, 0.795];
const TRAY_LEVEL: Point = [0.830, 0.579];
const TRAY_TUCKED: Point = [0.529, 0.528];

function _penguin(stage: StoryStage) {
  const { t, target } = stage;
  const launch = ease(t, 0.13, 0.25);
  const slide = ease(t, 0.18, 0.452);
  const scoop = ease(t, 0.416, 0.52);
  const waddle = ease(t, 0.60, 0.97);
  const tucked = ease(t, 0.64, 0.76);
  const tray: Point = [target.x, target.y];
  const ready: Point = [0.225, 0.26];
  const skim = Math.sin(Math.PI * slide) * 0.13;
  const slideTray = _offset(_point(ready, tray, slide), 0, skim + 0.08 * slide * (1 - scoop));
  const contact = _point(slideTray, tray, scoop);
  const carried = _point(contact, [0.029, 0.028], waddle);
  const rock = 0.052 * Math.sin(4 * Math.PI * waddle) * Math.sin(Math.PI * waddle);
  const fall = 0.54 * Math.sin(Math.PI * launch / 2) * (1 - scoop);
  const wobble = 0.018 * Math.abs(Math.sin(4 * Math.PI * waddle));
  const balanced = _offset(carried, 0, -wobble);

  if (launch < 1) {
    const kick = ease(t, 0.018, 0.13);
    stage.sprite(0, 0, 0, { opacity: (1 - kick) * (1 - launch), angle: -0.07 });
    stage.sprite(1, 0.19 * kick, -Math.sin(Math.PI * kick) * 0.06, { opacity: kick * (1 - launch), angle: 0.12 * kick });
  }
  if (launch > 0 && scoop < 1) _spriteAt(stage, 2, slideTray, TRAY_DIP, fall, launch * (1 - scoop));
  if (scoop > 0 && tucked < 1) _spriteAt(stage, 3, balanced, TRAY_LEVEL, rock, scoop * (1 - tucked));
  if (tucked > 0) _spriteAt(stage, 4, balanced, TRAY_TUCKED, rock, tucked);
  if (t >= 0.52) stage.hold(...balanced, rock);
}

export const legendStoryGrabs = {
  mango: _mango,
  'sir-stretchalot': _sirStretchalot,
  'agent-hue': _agentHue,
  sly: _sly,
  penguin: _penguin,
};

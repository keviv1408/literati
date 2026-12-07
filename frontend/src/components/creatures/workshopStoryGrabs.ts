import { ease, mix, type StoryStage } from './storyStage';

type Point = { x: number; y: number };
type Grip = readonly [x: number, y: number];

function _point(from: Point, to: Point, amount: number): Point {
  return { x: mix(from.x, to.x, amount), y: mix(from.y, to.y, amount) };
}

function _pivot(s: StoryStage, pose: number, at: Point, grip: Grip, angle = 0, scaleX = 1, scaleY = 1) {
  const x = (grip[0] - 0.5) * scaleX;
  const y = (grip[1] - 0.5) * scaleY;
  s.sprite(pose, at.x - x * Math.cos(angle) + y * Math.sin(angle),
    at.y - x * Math.sin(angle) - y * Math.cos(angle), { angle, scaleX, scaleY });
}

function _aim(target: Point) {
  return Math.atan2(target.y, Math.max(0.2, target.x));
}

function _trunk(s: StoryStage, root: Point, tip: Point, bend: number, pinch: number) {
  const { ctx } = s;
  const spanX = tip.x - root.x;
  const spanY = tip.y - root.y;
  const length = Math.max(0.001, Math.hypot(spanX, spanY));
  const curl = Math.min(0.16, length * 0.40);
  const sway = Math.min(0.34, length * 0.21);
  const a = { x: root.x + Math.min(0.34, length * 0.55), y: root.y + bend };
  const b = { x: tip.x - Math.min(0.33, length * 0.25), y: tip.y + curl };
  const segments = 32;
  const centers = Array.from({ length: segments + 1 }, (_, i) => {
    const u = i / segments;
    const v = 1 - u;
    const swing = sway * Math.sin(2 * Math.PI * u) * Math.sin(Math.PI * u);
    return {
      x: v ** 3 * root.x + 3 * v * v * u * a.x + 3 * v * u * u * b.x + u ** 3 * tip.x - swing * spanY / length,
      y: v ** 3 * root.y + 3 * v * v * u * a.y + 3 * v * u * u * b.y + u ** 3 * tip.y + swing * spanX / length,
    };
  });
  const trunk = centers.map((point, i) => {
    const prev = centers[Math.max(0, i - 1)];
    const next = centers[Math.min(segments, i + 1)];
    const heading = Math.atan2(next.y - prev.y, next.x - prev.x);
    const radius = mix(0.078, 0.027, i / segments);
    return { point, dx: -Math.sin(heading) * radius, dy: Math.cos(heading) * radius };
  });
  ctx.beginPath();
  ctx.moveTo(trunk[0].point.x - trunk[0].dx, trunk[0].point.y - trunk[0].dy);
  for (const { point, dx, dy } of trunk) ctx.lineTo(point.x - dx, point.y - dy);
  for (let i = trunk.length - 1; i >= 0; i--) {
    const { point, dx, dy } = trunk[i];
    ctx.lineTo(point.x + dx, point.y + dy);
  }
  ctx.closePath();
  ctx.fillStyle = '#657191';
  ctx.fill();
  ctx.lineCap = 'round';
  ctx.beginPath();
  const first = trunk[0];
  ctx.moveTo(first.point.x - first.dx * 0.32, first.point.y - first.dy * 0.32);
  for (const { point, dx, dy } of trunk) ctx.lineTo(point.x - dx * 0.32, point.y - dy * 0.32);
  ctx.strokeStyle = '#8a96b5';
  ctx.lineWidth = 0.037;
  ctx.stroke();

  for (let i = 2; i < trunk.length - 2; i += 2) {
    const { point, dx, dy } = trunk[i];
    ctx.beginPath();
    ctx.moveTo(point.x - dx * 0.58, point.y - dy * 0.58);
    ctx.quadraticCurveTo(point.x - dy * 0.27, point.y + dx * 0.27, point.x + dx * 0.7, point.y + dy * 0.7);
    ctx.strokeStyle = 'rgba(52,65,96,0.40)';
    ctx.lineWidth = 0.011;
    ctx.stroke();
  }

  const last = trunk[segments];
  const openingX = mix(0.013, -0.029, pinch);
  const openingY = mix(-0.078, -0.103, pinch);
  ctx.save();
  ctx.translate(tip.x, tip.y);
  ctx.rotate(0.32 * Math.atan2(-last.dx, last.dy));
  ctx.beginPath();
  ctx.moveTo(-0.053, 0.016);
  ctx.bezierCurveTo(-0.009, 0.031, 0.067, -0.006, openingX, openingY);
  ctx.strokeStyle = '#7d89aa';
  ctx.lineWidth = 0.066;
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(openingX, openingY, 0.025, 0.018, 0.48, 0, 2 * Math.PI);
  ctx.fillStyle = '#a4abc4';
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(openingX, openingY, 0.017, 0.011, 0.48, 0, 2 * Math.PI);
  ctx.fillStyle = '#454e6c';
  ctx.fill();
  ctx.restore();
}

function _elephant(s: StoryStage) {
  const { t, target, ctx } = s;
  if (t < 0.16) {
    s.sprite(t < 0.10 ? 0 : 1, 0, 0);
    return;
  }
  const localTip = { x: 0.335, y: -0.046 };
  const reach = ease(t, 0.16, 0.47);
  const reel = ease(t, 0.55, 0.89);
  const pinch = ease(t, 0.40, 0.50);
  const restingTip = { x: 0.268, y: 0.009 };
  const tip = _point(_point(restingTip, target, reach), localTip, reel);
  const shownTip = { x: tip.x, y: tip.y + 0.11 * Math.sin(Math.PI * reach) };
  const pose = t < 0.47 ? 2 : t < 0.79 ? 3 : 4;
  const bend = 0.06 + 0.23 * Math.sin(Math.PI * reach) + 0.095 * Math.sin(Math.PI * reel);
  if (t < 0.89) {
    // The animated trunk replaces the baked trunk while the head and feet stay planted.
    ctx.save();
    ctx.beginPath();
    ctx.rect(-0.55, -0.55, 0.72, 1.1);
    ctx.rect(0.17, -0.55, 0.40, 0.48);
    ctx.rect(0.17, 0.185, 0.40, 0.37);
    ctx.clip();
    s.sprite(pose, 0, 0, { scaleX: 1 - 0.032 * Math.sin(Math.PI * reel) });
    ctx.restore();
    ctx.save();
    _trunk(s, { x: 0.158, y: 0.035 }, shownTip, bend, pinch);
    ctx.restore();
  } else {
    s.sprite(4, 0, 0);
  }
  if (t >= 0.47) s.hold(shownTip.x, shownTip.y, -0.19 * reel + 0.12 * Math.sin(Math.PI * reel));
}

function _kangaroo(s: StoryStage) {
  const { t, target } = s;
  const aim = _aim(target);
  const launch = ease(t, 0.11, 0.46);
  const tilt = 0.22 * Math.sin(Math.PI * launch) + 0.18 * Math.sin(aim);
  const arch = Math.min(0.94, 0.34 + 0.15 * Math.hypot(target.x, target.y)) * (0.49 + 0.51 * Math.cos(aim));
  const landed = { x: target.x - 0.325, y: target.y + 0.055 };
  const pocket = { x: 0.153, y: 0.137 };
  if (t < 0.46) {
    const air = Math.sin(Math.PI * launch);
    const squash = 0.13 * Math.sin(Math.PI * ease(t, 0, 0.13));
    s.sprite(t < 0.14 ? 0 : t < 0.36 ? 1 : 2,
      launch * landed.x, launch * landed.y - arch * air + squash * 0.34,
      { angle: -tilt * launch + 0.20 * air, scaleX: 1 + squash, scaleY: 1 - squash });
    return;
  }
  const rebound = ease(t, 0.57, 0.87);
  const bob = Math.sin(Math.PI * rebound);
  const tuck = ease(t, 0.87, 0.99);
  const hand = _point(target, { x: 0.309, y: -0.047 }, rebound);
  hand.y -= 0.67 * bob;
  const lean = 0.16 * Math.sin(Math.PI * rebound) - 0.15 * Math.sin(Math.PI * ease(t, 0.46, 0.57));
  const sizeY = 1 - 0.12 * Math.sin(Math.PI * ease(t, 0.46, 0.59));
  if (tuck > 0) {
    s.sprite(4, 0, 0, { angle: -0.08 * Math.sin(Math.PI * tuck) });
  } else {
    _pivot(s, t < 0.57 ? 3 : 4, hand, t < 0.57 ? [0.831, 0.453] : [0.809, 0.453], lean, 1, sizeY);
  }
  const edge = _point(hand, pocket, tuck);
  s.hold(edge.x, edge.y, 0.33 * bob + 0.77 * tuck);
}

function _silk(s: StoryStage, from: Point, to: Point, sag: number, tension: number) {
  const { ctx } = s;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.quadraticCurveTo((from.x + to.x) / 2, (from.y + to.y) / 2 + sag, to.x, to.y);
  ctx.lineWidth = 0.035;
  ctx.strokeStyle = 'rgba(50,45,68,0.65)';
  ctx.stroke();
  ctx.lineWidth = mix(0.026, 0.012, tension);
  ctx.strokeStyle = '#efe4c4';
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(to.x, to.y, 0.032, 0.020, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#f3eacb';
  ctx.fill();
  ctx.restore();
}

function _spider(s: StoryStage) {
  const { t, target } = s;
  const aim = _aim(target);
  const planted = { x: 0.30 * Math.cos(aim), y: 0.18 * Math.sin(aim) };
  const body = _point({ x: 0, y: 0 }, planted, ease(t, 0.06, 0.28) - ease(t, 0.82, 0.98));
  const pose = t < 0.14 ? 0 : t < 0.25 ? 1 : t < 0.44 ? 2 : t < 0.84 ? 3 : 4;
  const winch = (ease(t, 0.49, 0.60) + ease(t, 0.61, 0.71) + ease(t, 0.73, 0.84)) / 3;
  const squeeze = Math.sin(Math.PI * ease(t, 0.49, 0.6))
    + Math.sin(Math.PI * ease(t, 0.61, 0.71)) + Math.sin(Math.PI * ease(t, 0.73, 0.84));
  const hand = { x: body.x + 0.372 - squeeze * 0.046, y: body.y + 0.125 + squeeze * 0.03 };
  if (t < 0.44) {
    s.sprite(pose, body.x, body.y, {
      angle: 0.18 * Math.sin(aim) * ease(t, 0.12, 0.35),
      scaleX: 1 + 0.08 * ease(t, 0.22, 0.39),
    });
  } else if (t < 0.84) {
    _pivot(s, pose, hand, [0.872, 0.625], -0.25 * squeeze);
  }
  const showTo = _point(hand, target, ease(t, 0.28, 0.44));
  if (t < 0.44) {
    const silkRoot = { x: body.x + 0.29, y: body.y + 0.10 };
    if (t >= 0.28) _silk(s, silkRoot, showTo, 0.10 * Math.sin(Math.PI * ease(t, 0.28, 0.44)), 0.3);
    return;
  }
  const edge = _point(target, hand, winch);
  if (t < 0.84) _silk(s, hand, edge, 0.073 * squeeze * (1 - winch), squeeze);
  else {
    edge.x -= 0.034 * ease(t, 0.84, 0.96);
    edge.y -= 0.106 * ease(t, 0.84, 0.96);
    _pivot(s, pose, edge, [0.838, 0.519], 0.12 * Math.sin(Math.PI * ease(t, 0.84, 0.98)));
  }
  s.hold(edge.x, edge.y, 0.24 * squeeze - 0.13 * ease(t, 0.84, 0.98));
}

function _pads(s: StoryStage, foot: Point, amount: number, angle: number) {
  const { ctx } = s;
  ctx.save();
  ctx.globalAlpha *= amount;
  ctx.translate(foot.x, foot.y);
  ctx.rotate(angle);
  ctx.strokeStyle = '#d7e382';
  ctx.lineWidth = 0.011;
  for (let toe = -1; toe <= 1; toe++) {
    ctx.beginPath();
    ctx.ellipse(toe * 0.034, Math.abs(toe) * 0.013, 0.018, 0.012, 0, 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.restore();
}

function _gecko(s: StoryStage) {
  const { t, target } = s;
  const wall = 0.57 * _aim(target);
  const crawl = (ease(t, 0.06, 0.17) + ease(t, 0.20, 0.29) + ease(t, 0.33, 0.44) + ease(t, 0.45, 0.53)) / 4;
  const stick = Math.sin(Math.PI * ease(t, 0.45, 0.55));
  const peel = ease(t, 0.54, 0.71);
  const retreat = ease(t, 0.71, 0.97);
  const wrist = { x: 0.341, y: -0.047 };
  if (t < 0.53) {
    const stride = Math.sin(4 * Math.PI * crawl);
    const reach = _point({ x: 0.33, y: -0.09 }, target, crawl);
    const pose = t < 0.065 ? 0 : t < 0.20 || (t >= 0.29 && t < 0.33) ? 1 : 2;
    const twist = wall * crawl + 0.12 * stride;
    _pivot(s, pose, reach, pose === 0 ? [0.83, 0.41] : [0.956, 0.43], twist, 1 + 0.05 * stride);
    _pads(s, { x: reach.x - 0.44, y: reach.y + 0.30 }, Math.abs(stride) * 0.70, twist);
    return;
  }
  const rip = Math.sin(Math.PI * peel);
  const offWall = { x: target.x + 0.07 * Math.sin(wall), y: target.y + 0.16 };
  const edge = _point(_point(target, offWall, peel), wrist, retreat);
  const angle = wall * (1 - retreat) + 0.48 * rip;
  const pose = t < 0.71 ? 3 : 4;
  _pivot(s, pose, edge, pose === 3 ? [0.903, 0.472] : [0.841, 0.453],
    angle, 1 + 0.07 * rip, 1 - 0.10 * stick);
  if (t < 0.71) _pads(s, target, 0.8 * (1 - peel), wall + Math.PI / 2);
  s.hold(edge.x, edge.y, 0.27 * rip + 0.39 * wall * retreat * (1 - retreat));
}

function _beetle(s: StoryStage) {
  const { t, target } = s;
  const ratchet = (ease(t, 0.09, 0.23) + ease(t, 0.26, 0.40)) / 2;
  const brace = ease(t, 0.40, 0.54);
  const leverage = ease(t, 0.53, 0.69);
  const stepHome = (ease(t, 0.66, 0.79) + ease(t, 0.81, 0.98)) / 2;
  const slope = 0.16 * _aim(target);
  const hornAtHome = { x: 0.147, y: -0.295 };
  if (t < 0.53) {
    const below = { x: target.x - 0.10 * (1 - brace), y: target.y + 0.29 * (1 - brace) };
    const horn = _point({ x: 0.14, y: -0.259 }, below, ratchet);
    const pose = t < 0.11 ? 0 : t < 0.40 ? 1 : 2;
    _pivot(s, pose, horn, [0.637, 0.220], slope * ratchet + 0.31 * brace, 1 + 0.09 * brace, 1 - 0.16 * brace);
    return;
  }
  const raised = { x: target.x + 0.08 * leverage, y: target.y - 0.32 * leverage };
  const edge = _point(raised, hornAtHome, stepHome);
  const effort = 0.05 * Math.sin(4 * Math.PI * stepHome);
  edge.y -= Math.abs(effort);
  const tip = 0.30 * (1 - leverage) - 0.30 * Math.sin(Math.PI * leverage);
  const pose = t < 0.69 ? 3 : 4;
  _pivot(s, pose, edge, pose === 3 ? [0.637, 0.218] : [0.647, 0.205],
    slope * (1 - stepHome) + tip + effort, 1 + 0.07 * (1 - leverage), 1 - 0.16 * (1 - leverage));
  s.hold(edge.x, edge.y, -0.46 * leverage * (1 - stepHome) + effort);
}

function _butterfly(s: StoryStage) {
  const { t, target, ctx } = s;
  const out = ease(t, 0.065, 0.52);
  const glide = ease(t, 0.59, 0.98);
  const loop = Math.PI * 2 * out;
  const loopRadius = Math.min(0.55, 0.16 + 0.12 * Math.hypot(target.x, target.y));
  const sweep = loopRadius * (1 - Math.cos(loop));
  const aim = _aim(target);
  const bank = -0.22 * Math.sin(loop) + 0.19 * Math.sin(Math.PI * glide);
  const feather = 1 - (0.31 - 0.23 * glide) * (0.5 - 0.5 * Math.cos(t * 54));
  const rise = Math.sin(Math.PI * glide);
  const carry = { x: 0.344, y: -0.119 };
  const edge = t < 0.52
    ? { x: out * target.x + 0.34 * (1 - out) - sweep * Math.sin(aim)
          + 0.70 * loopRadius * Math.sin(loop) * Math.sin(Math.PI * out),
        y: out * target.y - 0.07 * (1 - out) - sweep * Math.cos(aim) }
    : _point(target, carry, glide);
  if (t >= 0.52) edge.y -= 0.58 * rise;
  const pose = t < 0.11 ? 0 : t < 0.34 ? 1 : t < 0.52 ? 2 : t < 0.65 ? 3 : 4;
  const tips: readonly Grip[] = [[0.84, 0.53], [0.91, 0.353], [0.943, 0.43], [0.859, 0.444], [0.844, 0.381]];
  const [sx, sy] = tips[pose];
  ctx.save();
  ctx.translate(edge.x, edge.y);
  ctx.rotate(bank);
  ctx.translate(0.5 - sx, 0.5 - sy);
  // The wings can beat independently of the hand that holds the card.
  ctx.save();
  ctx.translate(0.07, 0);
  ctx.scale(feather, 1);
  ctx.translate(-0.07, 0);
  s.slice(pose, 0, 0, 0.58, 0.59, -0.50, -0.50, 0.58, 0.59);
  ctx.restore();
  ctx.beginPath();
  ctx.moveTo(0.08, -0.51);
  ctx.lineTo(0.51, -0.51);
  ctx.lineTo(0.51, 0.51);
  ctx.lineTo(-0.51, 0.51);
  ctx.lineTo(-0.51, 0.08);
  ctx.lineTo(0.08, 0.035);
  ctx.closePath();
  ctx.clip();
  s.sprite(pose, 0, 0);
  ctx.restore();
  if (t >= 0.52) s.hold(edge.x, edge.y, 0.28 * rise - 0.14 * glide);
}

export const workshopStoryGrabs = {
  elephant: _elephant,
  kangaroo: _kangaroo,
  spider: _spider,
  gecko: _gecko,
  beetle: _beetle,
  butterfly: _butterfly,
};

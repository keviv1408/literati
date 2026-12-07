import { type StoryStage, ease, mix } from './storyStage';

type Point = StoryStage['target'];
type Grip = readonly [x: number, y: number];

const _home = { x: 0, y: 0 };
const _frogCarry = [0.814, 0.561] as const;
const _octopusCarry = [0.810, 0.458] as const;
const _crabOpen = [0.914, 0.395] as const;
const _crabGrip = [0.902, 0.424] as const;
const _crabCarry = [0.842, 0.258] as const;
const _raccoonOpen = [0.880, 0.600] as const;
const _raccoonGrip = [0.864, 0.573] as const;
const _raccoonCarry = [0.732, 0.476] as const;
const _toucanOpen = [0.892, 0.390] as const;
const _toucanGrip = [0.872, 0.539] as const;
const _toucanCarry = [0.861, 0.337] as const;

function _between(from: Point, to: Point, amount: number): Point {
  return { x: mix(from.x, to.x, amount), y: mix(from.y, to.y, amount) };
}

function _tip(center: Point, [x, y]: Grip, angle = 0): Point {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: center.x + (x - 0.5) * cos - (y - 0.5) * sin,
    y: center.y + (x - 0.5) * sin + (y - 0.5) * cos,
  };
}

function _atTip(stage: StoryStage, pose: number, tip: Point, grip: Grip, angle = 0) {
  const delta = _tip(_home, grip, angle);
  stage.sprite(pose, tip.x - delta.x, tip.y - delta.y, { angle });
}

function _cropLimb(stage: StoryStage, pose: number, body: Point, cut: readonly Point[]) {
  const { ctx } = stage;
  ctx.save();
  ctx.beginPath();
  ctx.rect(body.x - 0.5, body.y - 0.5, 1, 1);
  cut.forEach(({ x, y }, index) => {
    if (index === 0) ctx.moveTo(body.x + x, body.y + y);
    else ctx.lineTo(body.x + x, body.y + y);
  });
  ctx.closePath();
  ctx.clip('evenodd');
  stage.sprite(pose, body.x, body.y);
  ctx.restore();
}

const _tongueCut = [
  { x: 0.125, y: 0.092 },
  { x: 0.21, y: 0.022 },
  { x: 0.50, y: 0.012 },
  { x: 0.50, y: 0.198 },
  { x: 0.140, y: 0.198 },
  { x: 0.123, y: 0.160 },
];

function _frogTongue(stage: StoryStage, root: Point, end: Point, curl: number) {
  const { ctx } = stage;
  const dx = end.x - root.x;
  const dy = end.y - root.y;
  const length = Math.hypot(dx, dy);
  const sag = Math.min(0.16, length * 0.20);
  const bend = { x: (root.x + end.x) / 2, y: (root.y + end.y) / 2 + sag };

  ctx.save();
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(root.x, root.y);
  ctx.quadraticCurveTo(bend.x, bend.y, end.x, end.y);
  ctx.strokeStyle = '#83374a';
  ctx.lineWidth = 0.057;
  ctx.stroke();
  ctx.strokeStyle = '#d46879';
  ctx.lineWidth = 0.043;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(root.x, root.y - 0.010);
  ctx.quadraticCurveTo(bend.x, bend.y - 0.013, end.x, end.y - 0.006);
  ctx.strokeStyle = '#f39ca0';
  ctx.lineWidth = 0.009;
  ctx.stroke();

  const hook = Math.min(0.09, length * 0.4) * curl;
  ctx.beginPath();
  ctx.moveTo(end.x, end.y);
  ctx.bezierCurveTo(end.x + hook * 0.56, end.y + hook * 0.48,
    end.x + hook * 0.75, end.y - hook * 0.62, end.x, end.y - hook * 0.68);
  ctx.strokeStyle = '#df7d89';
  ctx.lineWidth = 0.042;
  ctx.stroke();
  ctx.restore();
}

function _frog(stage: StoryStage) {
  const { t, target } = stage;

  if (t < 0.24) {
    const breath = Math.sin(ease(t, 0.04, 0.24) * Math.PI);
    const leans = t >= 0.12;
    stage.sprite(leans ? 1 : 0, 0, leans ? 0.074 + 0.019 * breath : 0.012 * breath,
      { scaleY: 1 - breath * 0.075 });
    return;
  }

  const contact = 0.43;
  const carry = _tip(_home, _frogCarry);
  if (t >= 0.82) {
    stage.sprite(4, 0, 0);
    stage.hold(carry.x, carry.y, -0.12);
    return;
  }

  const extend = ease(t, 0.24, contact);
  const wrap = ease(t, contact - 0.024, contact + 0.065);
  const reel = ease(t, 0.49, 0.82);
  const body = { x: 0, y: 0 };
  const mouth = { x: 0.126, y: 0.132 };
  const near = _between(mouth, target, extend);
  const tip = _between(near, carry, reel);

  _cropLimb(stage, t < contact ? 2 : 3, body, _tongueCut);
  _frogTongue(stage, mouth, tip, wrap);
  if (t >= contact) stage.hold(tip.x, tip.y, 0.18 * Math.sin(reel * Math.PI * 2) - 0.12 * reel);
}

const _armCut = [
  { x: 0.117, y: 0.130 },
  { x: 0.200, y: 0.033 },
  { x: 0.195, y: -0.085 },
  { x: 0.50, y: -0.112 },
  { x: 0.50, y: 0.226 },
  { x: 0.183, y: 0.207 },
];

function _octopusArm(stage: StoryStage, root: Point, tip: Point, curl: number) {
  const { ctx } = stage;
  const bend = { x: mix(root.x, tip.x, 0.57), y: mix(root.y, tip.y, 0.57) + 0.18 };
  const length = Math.hypot(tip.x - root.x, tip.y - root.y);
  const upper: Point[] = [];
  const lower: Point[] = [];
  const suckers: { x: number; y: number; angle: number; radius: number }[] = [];

  for (let index = 0; index <= 20; index++) {
    const u = index / 20;
    const left = 1 - u;
    const x = left * left * root.x + 2 * left * u * bend.x + u * u * tip.x;
    const y = left * left * root.y + 2 * left * u * bend.y + u * u * tip.y;
    const dx = left * (bend.x - root.x) + u * (tip.x - bend.x);
    const dy = left * (bend.y - root.y) + u * (tip.y - bend.y);
    const angle = Math.atan2(dy, dx);
    const radius = mix(0.062, 0.021, u);
    const nx = -Math.sin(angle) * radius;
    const ny = Math.cos(angle) * radius;
    upper.push({ x: x - nx, y: y - ny });
    lower.push({ x: x + nx, y: y + ny });
    if (index >= 4 && index % (length > 0.85 ? 2 : 4) === 0) {
      suckers.push({ x: x + nx * 0.57, y: y + ny * 0.57, angle, radius });
    }
  }

  ctx.save();
  ctx.beginPath();
  for (const point of upper.concat(lower.reverse())) ctx.lineTo(point.x, point.y);
  ctx.closePath();
  ctx.fillStyle = '#a34438';
  ctx.fill();
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#652f2c';
  ctx.lineWidth = 0.009;
  ctx.stroke();

  ctx.beginPath();
  for (const point of upper) ctx.lineTo(point.x, point.y);
  ctx.strokeStyle = '#d87959';
  ctx.stroke();

  for (const sucker of suckers) {
    ctx.beginPath();
    ctx.ellipse(sucker.x, sucker.y, sucker.radius * 0.62, sucker.radius * 0.34, sucker.angle, 0, Math.PI * 2);
    ctx.fillStyle = '#edb27e';
    ctx.fill();
    ctx.strokeStyle = '#b86450';
    ctx.lineWidth = 0.006;
    ctx.stroke();
  }

  const hook = Math.min(0.105, length * 0.55) * curl;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.bezierCurveTo(tip.x + hook * 0.65, tip.y + hook * 0.35,
    tip.x + hook * 0.87, tip.y - hook, tip.x, tip.y - hook * 0.63);
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#c3634b';
  ctx.lineWidth = 0.045;
  ctx.stroke();
  ctx.restore();
}

function _octopus(stage: StoryStage) {
  const { t, target } = stage;
  const range = Math.hypot(target.x, target.y);
  const travel = Math.max(0, 1 - 1.03 / Math.max(range, 1));
  const stop = _between(_home, target, travel * 0.90);
  const advance = ease(t, 0.04, 0.34);
  const retreat = ease(t, 0.56, 0.92);
  const body = _between(stop, _home, 1 - advance * (1 - retreat));
  body.y -= 0.078 * Math.sin(advance * Math.PI) * (1 - retreat);

  if (t < 0.31) {
    stage.sprite(t < 0.12 ? 0 : 1, body.x, body.y);
    return;
  }

  const carry = _tip(_home, _octopusCarry);
  if (t >= 0.92) {
    stage.sprite(4, 0, 0);
    stage.hold(carry.x, carry.y, -0.09);
    return;
  }

  const contact = 0.49;
  const root = { x: body.x + 0.105, y: body.y + 0.105 };
  const idle = { x: body.x + 0.305, y: body.y - 0.025 };
  const lock = _between(idle, target, ease(t, 0.31, contact));
  const spool = ease(t, 0.55, 0.92);
  const tip = _between(lock, carry, spool);
  tip.y += 0.15 * Math.sin(Math.PI * spool);
  const curl = ease(t, contact - 0.015, contact + 0.085);

  _octopusArm(stage, root, tip, curl);
  _cropLimb(stage, t < contact ? 2 : 3, body, _armCut);
  if (t >= contact) stage.hold(tip.x, tip.y, -0.09 * spool + 0.24 * Math.sin(spool * Math.PI));
}

function _crabClaw(stage: StoryStage, body: Point, open: number) {
  const { ctx } = stage;
  const pivot = { x: body.x + 0.128, y: body.y + 0.064 };
  const angle = mix(0.81, 0, open);
  const cut = [
    { x: 0.196, y: 0.154 },
    { x: 0.105, y: 0.078 },
    { x: 0.127, y: -0.084 },
    { x: 0.246, y: -0.191 },
    { x: 0.50, y: -0.191 },
    { x: 0.50, y: 0.145 },
  ];
  _cropLimb(stage, 2, body, cut);
  ctx.save();
  ctx.translate(pivot.x, pivot.y);
  ctx.rotate(angle);
  ctx.beginPath();
  cut.forEach(({ x, y }, index) => {
    if (index === 0) ctx.moveTo(x - 0.128, y - 0.064);
    else ctx.lineTo(x - 0.128, y - 0.064);
  });
  ctx.closePath();
  ctx.clip();
  stage.slice(2, 0.60, 0.30, 0.40, 0.36, -0.028, -0.264, 0.40, 0.36);
  ctx.restore();
}

function _crab(stage: StoryStage) {
  const { t, target } = stage;
  const contact = 0.52;
  const openDelta = _tip(_home, _crabOpen);
  const receiver = { x: target.x - openDelta.x, y: target.y - openDelta.y };
  const feint = ease(t, 0.03, 0.145) - ease(t, 0.145, 0.28);
  const lunge = ease(t, 0.22, contact);
  const body = _between(_home, receiver, lunge);
  body.x -= 0.18 * feint;
  body.y += 0.055 * feint;

  if (t < 0.32) {
    stage.sprite(t < 0.13 || t > 0.27 ? 0 : 1, body.x, body.y, { angle: feint * 0.19 });
    return;
  }
  if (t < contact) {
    _crabClaw(stage, body, ease(t, 0.32, 0.50));
    return;
  }

  const raised = _tip(_home, _crabCarry);
  const recoil = ease(t, contact, 0.568) - ease(t, 0.568, 0.66);
  const pull = ease(t, 0.63, 0.945);
  const hold = _between(target, raised, pull);
  hold.x -= recoil * 0.085;
  hold.y -= recoil * 0.072;
  const scuttle = Math.sin(pull * Math.PI * 7) * Math.sin(pull * Math.PI);
  hold.y += scuttle * 0.037;
  const angle = -recoil * 0.15 + scuttle * 0.11;
  const scoop = ease(t, 0.665, 0.73);
  const pinch = { x: hold.x, y: hold.y + 0.02 * scoop * (1 - pull) };

  if (scoop < 0.5) _atTip(stage, 3, pinch, _crabGrip, angle);
  else _atTip(stage, 4, pinch, _crabCarry, angle);
  stage.hold(pinch.x, pinch.y, -0.28 * scoop + angle);
}

function _raccoonSecondPaw(stage: StoryStage, edge: Point, palm: number) {
  const { ctx } = stage;
  const x = edge.x - mix(0.09, 0.045, palm);
  const y = edge.y + mix(0.154, 0.046, palm);
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(x, y, 0.063, 0.047, -0.45, 0, Math.PI * 2);
  ctx.clip();
  stage.slice(0, 0.381, 0.498, 0.144, 0.132, x - 0.072, y - 0.059, 0.144, 0.119);
  ctx.restore();
}

function _raccoon(stage: StoryStage) {
  const { t, target } = stage;
  const contact = 0.54;
  const open = _tip(_home, _raccoonOpen);
  const approach = { x: target.x - open.x, y: target.y - open.y };
  const prowl = ease(t, 0.065, 0.32) * 0.72 + ease(t, 0.39, contact) * 0.28;
  const body = _between(_home, approach, prowl);
  const peek = ease(t, 0.24, 0.37) - ease(t, 0.37, 0.48);
  body.y += 0.092 * peek - 0.039 * Math.sin(prowl * Math.PI * 6) * Math.sin(prowl * Math.PI);

  if (t < contact) {
    const pose = t < 0.14 ? 0 : t < 0.40 ? 1 : 2;
    stage.sprite(pose, body.x, body.y, { angle: 0.072 * peek });
    return;
  }

  const palm = ease(t, 0.54, 0.64);
  const pocket = ease(t, 0.68, 0.94);
  const carry = _tip(_home, _raccoonCarry);
  const hide = { x: 0.126, y: 0.12 };
  const tuck = ease(t, 0.88, 1);
  const snatch = { x: target.x - 0.22 * palm, y: target.y + 0.09 * palm };
  const tip = _between(snatch, _between(carry, hide, tuck), pocket);
  const angle = 0.23 * palm - 0.08 * pocket;
  const pose = t < 0.68 ? 3 : 4;

  _atTip(stage, pose, tip, pose === 3 ? _raccoonGrip : _raccoonCarry, 0.075 * palm * (1 - pocket));
  if (t >= 0.565 && t < 0.76) _raccoonSecondPaw(stage, tip, palm * (1 - ease(t, 0.69, 0.76)));
  stage.hold(tip.x, tip.y, angle);
}

function _toucan(stage: StoryStage) {
  const { t, target } = stage;
  const contact = 0.46;
  const flight = ease(t, 0.09, contact);
  const distance = Math.hypot(target.x, target.y);
  const gain = Math.min(0.37, distance * 0.11);
  const dive = Math.sin(flight * Math.PI);
  const angle = -0.21 * dive + 0.26 * ease(t, 0.31, contact);
  const home = _tip(_home, _toucanOpen);
  const beak = _between(home, target, flight);
  beak.y -= gain * dive;

  if (t < contact) {
    if (t < 0.12) {
      const coil = Math.sin(ease(t, 0, 0.12) * Math.PI);
      stage.sprite(0, 0, 0.040 * coil, { angle: -0.10 * coil });
    } else {
      _atTip(stage, t < 0.32 ? 1 : 2, beak, t < 0.32 ? [0.846, 0.443] : _toucanOpen, angle);
    }
    return;
  }

  const upright = _tip(_home, _toucanCarry);
  const lift = ease(t, contact, 0.565);
  const launch = { x: mix(target.x, upright.x, 0.28 * lift), y: mix(target.y, upright.y, 0.28 * lift) - lift * 0.12 };
  if (t < 0.565) {
    _atTip(stage, 3, launch, _toucanGrip, mix(0.26, -0.30, lift));
    stage.hold(launch.x, launch.y, mix(0, -0.36, lift));
    return;
  }

  const toss = ease(t, 0.565, 0.80);
  const from = { x: mix(target.x, upright.x, 0.28), y: mix(target.y, upright.y, 0.28) - 0.12 };
  const settle = ease(t, 0.80, 0.95);
  const catchPoint = _between(upright, { x: 0.54, y: -0.28 }, 0.50);
  const card = _between(from, catchPoint, toss);
  const arc = Math.sin(toss * Math.PI);
  card.x = mix(card.x, upright.x, settle);
  card.y = mix(card.y, upright.y, settle) - arc * Math.min(0.31, 0.16 + distance * 0.045);

  const chase = arc * 0.18;
  const birdTip = { x: card.x + chase, y: card.y + chase * 1.6 };
  _atTip(stage, 4, birdTip, _toucanCarry, -0.3 * (1 - toss) + 0.22 * arc);
  stage.hold(card.x, card.y, -0.36 + (toss + 0.03 * settle) * 2 * Math.PI);
}

export const docksideStoryGrabs = {
  raccoon: _raccoon,
  crab: _crab,
  frog: _frog,
  octopus: _octopus,
  toucan: _toucan,
};

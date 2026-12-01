import { Group, MathUtils, Vector2, Vector3 } from 'three';
import type { Model, Part, Point, Pose } from './geometry';
import type { createRetrievalLimb } from './retrievalLimb';

const jade = 0x197668;
const leaf = 0x429c80;
const pistachio = 0x9cc78c;
const ink = 0x152e39;
const amber = 0xffbe37;

function _ease(t: number, start: number, end: number) {
  return MathUtils.smoothstep(t, start, end);
}

export function createAgentHue(model: Model) {
  const torso: Part = [];
  model.oval(torso, jade, [-0.16, -0.14, 0], [0.54, 0.43, 0.32], 0.30);
  model.oval(torso, pistachio, [0.05, -0.19, 0.16], [0.29, 0.34, 0.24], -0.16);
  for (let i = 0; i < 4; i++) {
    model.oval(torso, leaf, [-0.53 + i * 0.13, 0.14 + i * 0.065, -0.01], [0.075, 0.11, 0.09], -0.32);
  }
  const body = model.finish(torso);
  const pigment = body.material.clone();
  pigment.emissive.setHex(0xffa61d);
  pigment.emissiveIntensity = 0;
  body.material = pigment;

  const spiral: Point[] = [[-0.45, -0.21, 0.05], [-0.63, -0.48, 0.08]];
  for (let i = 0; i <= 22; i++) {
    const a = -Math.PI * 0.39 - i / 22 * Math.PI * 2.28;
    const r = 0.31 - i / 22 * 0.255;
    spiral.push([-0.76 + r * Math.cos(a), -0.23 + r * Math.sin(a), 0.12 + i * 0.002]);
  }
  const coil: Part = [];
  model.stroke(coil, leaf, spiral, 0.113, 0.032);
  const tail = model.finish(coil);
  for (const x of [-0.36, 0.26]) {
    const foot: Part = [];
    model.stroke(foot, jade, [[x, -0.29, 0.17], [x - 0.11, -0.44, 0.26], [x, -0.55, 0.28]], 0.105, 0.063);
    for (const side of [-1, 1]) {
      model.oval(foot, pistachio, [x + side * 0.056, -0.56, 0.32], [0.091, 0.047, 0.072], side * 0.18);
    }
    model.finish(foot);
  }

  const head = new Group();
  head.position.set(0.12, 0.26, 0.12);
  model.root.add(head);
  const face: Part = [];
  model.oval(face, leaf, [-0.08, 0.15, -0.02], [0.33, 0.46, 0.27], 0.36);
  model.oval(face, jade, [0.06, 0.045, 0.12], [0.49, 0.32, 0.35], -0.08);
  model.oval(face, pistachio, [0.14, -0.07, 0.26], [0.40, 0.17, 0.24], -0.05);
  model.stroke(face, ink, [[-0.15, -0.065, 0.42], [0.07, -0.095, 0.50], [0.27, -0.095, 0.48], [0.48, -0.074, 0.35]], 0.019, 0.012);
  model.finish(face, head);
  const mouth = new Group();
  mouth.position.set(0.23, -0.09, 0.51);
  head.add(mouth);

  const eyes = [-1, 1].map(side => {
    const pivot = new Group();
    pivot.position.set(side < 0 ? -0.265 : 0.34, side < 0 ? 0.27 : 0.20, 0.22);
    head.add(pivot);
    const turret: Part = [];
    model.oval(turret, leaf, [0, 0, 0], [0.245, 0.245, 0.22]);
    model.oval(turret, 0x77b78e, [0, 0, 0.11], [0.201, 0.20, 0.16]);
    model.oval(turret, ink, [0, 0, 0.21], [0.154, 0.147, 0.095]);
    model.oval(turret, 0xffdb84, [0, 0, 0.254], [0.128, 0.119, 0.088]);
    model.oval(turret, ink, [0, 0, 0.314], [0.078, 0.087, 0.048]);
    model.oval(turret, 0xfffae3, [-0.025, 0.037, 0.354], [0.024, 0.024, 0.012]);
    model.finish(turret, pivot);
    return pivot;
  });

  const arm = new Group();
  arm.position.set(0.10, -0.06, 0.39);
  model.root.add(arm);
  const sleeve: Part = [];
  model.stroke(sleeve, jade, [[0, 0, 0], [-0.11, -0.16, 0.02], [0.035, -0.21, 0.10]], 0.082, 0.061);
  model.oval(sleeve, pistachio, [0.074, -0.22, 0.1], [0.089, 0.055, 0.063]);
  model.finish(sleeve, arm);

  const cheek: Part = [];
  model.oval(cheek, amber, [0, 0, 0], [0.24, 0.082, 0.06], -0.03);
  const blush = model.finish(cheek, head);
  blush.position.set(-0.018, -0.006, 0.432);
  const flank: Part = [];
  for (let i = 0; i < 3; i++) {
    model.oval(flank, i === 1 ? 0xffdc79 : amber, [i * 0.106, i * 0.056, 0.02 + i * 0.023],
      [0.065, 0.15, 0.057], 0.43);
  }
  const stripes = model.finish(flank);
  stripes.position.set(-0.48, -0.19, 0.25);

  function colour(amount: number) {
    pigment.emissiveIntensity = 0.85 * amount;
    for (const patch of [blush, stripes]) {
      patch.visible = amount > 0.01;
      patch.scale.set(amount, amount, amount);
    }
  }
  function gaze(left: number, right: number, leftUp: number, rightUp: number) {
    eyes[0].rotation.set(-leftUp, left, 0, 'YXZ');
    eyes[1].rotation.set(-rightUp, right, 0, 'YXZ');
  }
  const pose: Pose = (activity, phase, role) => {
    const shut = role === 'giver' ? _ease(phase, 0.22, 0.39) * (1 - _ease(phase, 0.68, 0.88)) : 0;
    gaze(-0.60 - activity * 0.74, 0.37 + activity * 0.75, 0.25 + activity * 0.50, -0.21 - activity * 0.62);
    eyes[1].scale.y = 1 - shut * 0.76;
    head.rotation.set(0.13 * activity, -0.38 * activity, (role === 'asker' ? 0.22 : -0.13) * activity);
    head.position.set(0.12, 0.26 - activity * 0.12, 0.12);
    tail.rotation.z = activity * 0.10;
    arm.rotation.z = -activity * 0.37;
    colour(0);
  };
  function introduction(mode: 'preview' | 'unlock', t: number) {
    pose(0, 0);
    const salute = _ease(t, 0.12, 0.37) * (1 - _ease(t, 0.65, 0.91));
    const rise = mode === 'unlock' ? 1 - _ease(t, 0.08, 0.41) : 0;
    head.position.y += -0.28 * rise + 0.10 * salute;
    head.rotation.z = 0.24 * salute;
    arm.rotation.z = 2.52 * salute;
    gaze(-0.60 + salute * 0.98, 0.37 - 0.72 * salute, 0.25 + salute * 0.18, -0.21 + salute * 0.45);
    tail.rotation.z = -0.21 * salute;
    if (mode === 'unlock') colour(_ease(t, 0.39, 0.53) * (1 - _ease(t, 0.73, 0.94)));
  }
  return { pose, gaze, colour, head, mouth, tail, introduction, dispose: () => pigment.dispose() };
}

export function agentHueMotion(root: Group, rig: ReturnType<typeof createAgentHue>,
  limb: ReturnType<typeof createRetrievalLimb>, home: Vector2, source: Vector2, size: number, card: HTMLElement,
  alternate: boolean) {
  const direction = source.clone().sub(home).normalize();
  const half = new Vector2((card.offsetWidth || 48) / 2, (card.offsetHeight || 72) / 2);
  const edge = direction.clone().multiplyScalar(-1 / Math.max(Math.abs(direction.x) / half.x, Math.abs(direction.y) / half.y, 0.001));
  const sideHit = Math.abs(direction.x) * half.y > Math.abs(direction.y) * half.x;
  const cardCenter = new Vector2(), offset = new Vector2(), base = new Vector3(), tip = new Vector3();
  const origin = new Vector2();
  const scale = size / 2.28;
  const rest = Math.max(0.8, Math.min(1, size / 48));
  rig.pose(0, 0);
  return (t: number) => {
    const sight = _ease(t, 0, 0.105);
    const lock = _ease(t, 0.115, 0.22);
    const dart = _ease(t, 0.275, 0.35);
    const press = _ease(t, 0.35, 0.415);
    const pull = _ease(t, 0.47, 0.76);
    const reset = _ease(t, 0.78, 1);
    const tug = _ease(t, 0.405, 0.48) * (1 - _ease(t, 0.48, 0.63));
    const spring = Math.sin(Math.PI * _ease(t, 0.56, 0.78));
    const tell = _ease(t, 0.69, 0.775) * (1 - _ease(t, 0.90, 0.995));
    const aimX = direction.x * 0.95, aimY = direction.y * 0.68;
    const yaw = direction.x * lock * (1 - reset) * (direction.x < 0 ? 1.02 : 0.48);
    const watch = _ease(t, 0, 0.055) * (1 - reset);
    const scoutX = MathUtils.lerp(-0.60, aimX, watch);
    const scoutY = MathUtils.lerp(0.25, 0.71, watch);
    const sightCard = _ease(t, 0.045, 0.15) * (1 - reset);
    const spy = alternate ? tell : 0;
    // Counter-rotate the turrets so the pupils stay visible as the head turns.
    rig.gaze(MathUtils.lerp(scoutX, -aimX, spy) - yaw,
      MathUtils.lerp(0.37, aimX, sightCard) - yaw, MathUtils.lerp(scoutY, aimY, lock * (1 - reset)) + spy * 0.42,
      MathUtils.lerp(-0.21, aimY, sightCard));
    rig.head.rotation.set(-direction.y * lock * (1 - reset) * 0.13, yaw,
      -direction.x * (tug * 0.16 - spring * (alternate ? 0.27 : 0.11)));
    rig.head.position.x = 0.12 + Math.min(direction.x, 0) * 0.19 * lock * (1 - reset);
    rig.tail.rotation.z = -tug * 0.29 + spring * (alternate ? 0.15 : 0.36);
    rig.colour(tell);
    const shift = size * (0.32 * tug - spring * (alternate ? 0.135 : 0.065));
    root.position.set(home.x + direction.x * shift, home.y + direction.y * shift, 0);
    root.rotation.set(0, 0, 0);
    root.scale.setScalar(scale * (1 + 0.26 * sight * (1 - reset)));
    rig.mouth.getWorldPosition(base);
    const angle = -direction.x * (0.095 * tug + 0.15 * Math.sin(Math.PI * pull));
    const cardScale = rest * (1 - 0.84 * _ease(t, 0.64, 0.785));
    offset.copy(edge).rotateAround(origin, angle).multiplyScalar(cardScale);
    cardCenter.copy(source);
    cardCenter.x += (base.x - offset.x - source.x) * pull;
    cardCenter.y += (base.y - offset.y - source.y) * pull;
    card.style.transform = `translate3d(${cardCenter.x - source.x}px,${source.y - cardCenter.y}px,0) rotate(${-angle}rad) scale(${cardScale})`;
    card.style.opacity = String(1 - _ease(t, 0.724, 0.78));
    tip.set(cardCenter.x + offset.x, cardCenter.y + offset.y, base.z + 2).lerp(base, 1 - dart);
    const length = Math.hypot(tip.x - base.x, tip.y - base.y);
    const tension = _ease(t, 0.385, 0.48) * (1 - pull);
    const arch = Math.min(size * 0.26, length * 0.10) * (1 - 0.96 * tension);
    limb.draw(base, tip, size * (0.057 - 0.018 * tension), arch, 0, 0, 0, {
      press, angle: (sideHit ? Math.PI / 2 : 0) + angle, radius: Math.min(size * 0.128, half.x * 0.32),
    });
  };
}

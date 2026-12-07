import { Group, MathUtils, Vector2, Vector3 } from 'three';
import type { Model, Part, Pose } from './geometry';
import { createStretchalotNeck } from './stretchalotNeck';

const honey = 0xe7a342,
  cream = 0xffdc9c,
  chestnut = 0x814323,
  hoof = 0x44322f;
const rest = new Vector2(0.09, 0.49);
const smooth = (t: number, a: number, b: number) => MathUtils.smoothstep(t, a, b);
const beat = (t: number, a: number, b: number) => Math.sin(Math.PI * smooth(t, a, b));

function _build(model: Model) {
  const body: Part = [];
  for (const [x, y, z] of [
    [-0.34, -0.75, -0.16],
    [0.18, -0.76, -0.15],
    [-0.24, -0.81, 0.16],
    [0.3, -0.81, 0.18],
  ]) {
    model.oval(body, honey, [x, y, z], [0.092, 0.224, 0.093], -0.04);
    model.oval(body, cream, [x + 0.005, y - 0.105, z + 0.01], [0.074, 0.092, 0.077]);
    model.oval(body, hoof, [x + 0.017, y - 0.172, z + 0.017], [0.097, 0.069, 0.107], 0.04);
  }
  model.stroke(
    body,
    chestnut,
    [
      [-0.36, -0.46, 0],
      [-0.57, -0.52, 0],
      [-0.62, -0.71, 0.02],
    ],
    0.036,
    0.019,
  );
  model.oval(body, hoof, [-0.62, -0.73, 0.03], [0.061, 0.091, 0.046], -0.2);
  model.oval(body, honey, [-0.035, -0.5, 0], [0.49, 0.262, 0.24], 0.09);
  model.oval(body, cream, [-0.02, -0.61, 0.16], [0.322, 0.112, 0.085], 0.09);
  for (const [x, y, z, r] of [
    [-0.38, -0.5, 0.162, 0.08],
    [-0.24, -0.395, 0.184, 0.09],
    [-0.23, -0.548, 0.217, 0.065],
    [-0.07, -0.47, 0.238, 0.074],
    [0.044, -0.364, 0.193, 0.074],
    [0.29, -0.46, 0.16, 0.072],
  ]) {
    model.oval(body, chestnut, [x, y, z], [r, r * 0.8, 0.021], x * 2);
  }
  // The regiment's bottle-green sash and brass rosette stay with the planted chest.
  model.oval(body, 0x184a42, [0.09, -0.493, 0.192], [0.102, 0.251, 0.087], -0.38);
  model.stroke(
    body,
    0xdba347,
    [
      [0.035, -0.34, 0.247],
      [0.085, -0.45, 0.28],
      [0.16, -0.6, 0.247],
    ],
    0.013,
    0.013,
  );
  model.oval(body, 0xfbd679, [0.13, -0.485, 0.281], [0.065, 0.069, 0.027]);
  model.oval(body, 0x8c5032, [0.13, -0.485, 0.31], [0.031, 0.034, 0.012]);
  for (const y of [-0.59, -0.55, -0.405, -0.37]) {
    const x = 0.09 - (y + 0.493) * 0.39;
    model.stroke(
      body,
      0xae6c43,
      [
        [x - 0.067, y + 0.024, 0.252],
        [x, y, 0.28],
        [x + 0.053, y - 0.02, 0.259],
      ],
      0.008,
      0.008,
    );
  }
  model.finish(body).name = 'planted-hooves';

  const head = new Group();
  model.root.add(head);
  const face: Part = [];
  model.oval(face, honey, [0, 0.037, 0.087], [0.272, 0.263, 0.215], -0.15);
  model.oval(face, chestnut, [-0.147, 0.046, 0.24], [0.063, 0.081, 0.035], -0.5);
  model.oval(face, honey, [0.13, -0.019, 0.18], [0.239, 0.167, 0.172], -0.29);
  model.oval(face, cream, [0.215, -0.09, 0.257], [0.216, 0.123, 0.162], -0.14);
  model.oval(face, 0x915738, [0.331, -0.058, 0.375], [0.04, 0.021, 0.02], 0.2);
  model.oval(face, 0x915738, [0.195, -0.055, 0.412], [0.035, 0.021, 0.014], -0.18);
  const eyes: Part = [];
  for (const [x, y, z, r] of [
    [0.17, 0.134, 0.231, 0.078],
    [-0.033, 0.122, 0.277, 0.097],
  ]) {
    model.oval(face, 0xfff4cf, [x, y, z], [r, r * 0.96, r * 0.44]);
    model.oval(eyes, 0x302924, [x + 0.011, y - 0.008, z + r * 0.41], [r * 0.48, r * 0.6, 0.018]);
    model.oval(eyes, 0xfffbea, [x + 0.02, y + 0.011, z + r * 0.41 + 0.017], [0.014, 0.017, 0.008]);
    model.stroke(
      face,
      0x70412a,
      [
        [x - r * 0.85, y + r * 0.95, z + 0.015],
        [x, y + r * 1.06, z + 0.027],
        [x + r * 0.76, y + r * 0.83, z + 0.019],
      ],
      0.024,
      0.015,
    );
  }
  const rim: [number, number, number][] = [];
  for (let i = 0; i <= 16; i++) {
    const a = (i * Math.PI) / 8;
    rim.push([-0.033 + 0.109 * Math.cos(a), 0.122 + 0.111 * Math.sin(a), 0.319]);
  }
  model.stroke(face, 0xd7a74c, rim, 0.011, 0.011);
  model.stroke(
    face,
    0xc79850,
    [
      [-0.14, 0.122, 0.306],
      [-0.189, 0.067, 0.274],
      [-0.204, -0.01, 0.228],
      [-0.189, -0.04, 0.183],
    ],
    0.008,
    0.008,
  );
  model.finish(face, head);
  const pupils = model.finish(eyes, head);
  const chin: Part = [];
  model.oval(chin, 0xc58250, [0.2, -0.181, 0.241], [0.178, 0.061, 0.14], -0.06);
  const lip = model.finish(chin, head);
  const grip = new Group();
  grip.name = 'card-grip';
  grip.position.set(0.349, -0.155, 0.333);
  head.add(grip);

  const ears = [-1, 1].map((side) => {
    const ear = new Group();
    ear.position.set(side * 0.188, 0.194, 0.055);
    head.add(ear);
    const p: Part = [];
    model.oval(p, honey, [side * 0.099, 0.045, 0], [0.158, 0.07, 0.061], side * 0.36);
    model.oval(p, 0xae6545, [side * 0.106, 0.046, 0.051], [0.111, 0.036, 0.017], side * 0.36);
    model.finish(p, ear);
    return ear;
  });
  const horns = [-1, 1].map((side) => {
    const horn = new Group();
    head.add(horn);
    horn.position.set(side * 0.105, 0.224, 0.076);
    const p: Part = [];
    model.stroke(
      p,
      honey,
      [
        [0, 0, 0],
        [side * 0.018, 0.09, 0],
        [side * 0.049, 0.2, -0.012],
      ],
      0.041,
      0.035,
    );
    model.oval(p, chestnut, [side * 0.05, 0.211, -0.012], [0.061, 0.061, 0.056]);
    model.finish(p, horn);
    return horn;
  });
  const bend = createStretchalotNeck(model);
  const c1 = new Vector2(),
    c2 = new Vector2();
  function shape(
    tip: Vector2,
    bowX: number,
    bowY: number,
    settle: number,
    thickness = 0,
    min?: Vector2,
    max?: Vector2,
  ) {
    head.position.set(tip.x, tip.y, 0.08);
    c1.set(0.16 + (tip.x - 0.16) * 0.09 + bowX * 0.55 + settle, -0.45 + (tip.y + 0.45) * 0.53 + bowY);
    c2.set(tip.x - (tip.x - 0.16) * 0.27 + bowX - settle * 0.65, tip.y - (tip.y + 0.45) * 0.17 + bowY * 0.68);
    if (min && max) {
      c1.clamp(min, max);
      c2.clamp(min, max);
    }
    bend(tip, c1, c2, thickness);
  }
  function expression(gaze: number, open: number, earsAngle: number, hornsAngle: number) {
    pupils.position.set(0.04 * gaze, -0.014 * Math.abs(gaze), 0);
    lip.position.y = -0.093 * open;
    ears.forEach((ear, i) => (ear.rotation.z = (i ? 1 : -1) * earsAngle));
    horns.forEach((horn, i) => (horn.rotation.z = hornsAngle * (i ? 0.84 : 1.1)));
  }
  return { head, grip, shape, expression };
}
const rigs = new WeakMap<Group, ReturnType<typeof _build>>();

export function createSirStretchalot(model: Model): Pose {
  const rig = _build(model);
  rigs.set(model.root, rig);
  const tip = new Vector2();
  return (activity, phase, gesture) => {
    const refusal = gesture === 'giver' || gesture === 'asker';
    const salute = gesture === 'greeting';
    const entrance = gesture === 'unlock';
    const shake = Math.sin(phase * Math.PI * 4) * activity;
    const bow = salute ? beat(phase, 0.28, 0.88) : 0;
    const gather = entrance ? 1 - smooth(phase, 0.19, 0.55) : 0;
    const flourish = entrance ? beat(phase, 0.37, 0.68) : 0;
    const nod = entrance ? beat(phase, 0.72, 0.93) : 0;
    rig.head.scale.setScalar(1);
    tip.copy(rest);
    tip.x += (refusal ? -0.17 * activity + 0.11 * shake : 0.075 * bow) - 0.58 * gather + 0.2 * flourish;
    tip.y += (refusal ? 0.13 * activity : 0) - 0.25 * bow - 0.65 * gather + 0.13 * flourish - 0.12 * nod;
    rig.head.rotation.set(
      0.05 * bow,
      -0.12 + (refusal ? 0.82 * shake : 0.25 * activity),
      (refusal ? 0.18 * activity : 0) - 0.43 * bow + 0.72 * gather - 0.3 * nod,
    );
    rig.expression(
      refusal ? -activity : 0.55 * activity,
      0,
      refusal ? -0.6 * activity : 0.35 * flourish,
      refusal ? -0.24 * shake : 0.22 * flourish,
    );
    rig.shape(tip, -0.085 - 0.44 * gather, 0.08 + 0.16 * flourish, refusal ? -0.18 * activity : 0);
  };
}

export function stretchalotMotion(
  root: Group,
  start: Vector2,
  source: Vector2,
  size: number,
  card: HTMLElement,
  width: number,
  height: number,
) {
  const rig = rigs.get(root)!;
  const scale = size / 2.28;
  root.position.set(start.x, start.y, 0);
  root.scale.setScalar(scale);
  root.rotation.set(0, 0, 0);
  const side = Math.sign(source.x - start.x) || 1;
  const halfW = card.offsetWidth / 2 || 24,
    halfH = card.offsetHeight / 2 || 36;
  const closeUp = MathUtils.clamp(112 / size - 1, 0, 2.15);
  const corner = new Vector2(
    (source.x < width / 2 ? 1 : -1) * (halfW - 2),
    (-source.y < Math.max(height * 0.2, halfH + scale * (1 + closeUp) * 0.76) ? -1 : 1) * (halfH - 2),
  );
  const target = source.clone().add(corner);
  const distance = start.distanceTo(target);
  const alternate = Boolean(root.userData.correctCard);
  root.userData.correctCard = !alternate;
  const tip = new Vector2(),
    point = new Vector2(),
    marker = new Vector3(),
    anchor = new Vector2();
  const arch = Math.min(
    distance * 0.24,
    size * 0.85,
    Math.max(0, -Math.max(start.y, target.y) - size * 0.34),
  );
  const stageLift = Math.min(distance * 0.57, Math.max(0, -start.y - size * 0.56), height * 0.31);
  const inset = scale * (0.19 + 0.18 * closeUp);
  const min = new Vector2(inset - start.x, -height + inset - start.y).divideScalar(scale);
  const max = new Vector2(width - inset - start.x, -inset - start.y).divideScalar(scale);
  const edge = new Vector2();
  return (t: number) => {
    const measure = beat(t, 0, 0.2);
    const extend = smooth(t, 0.14, 0.405);
    const pull = smooth(t, 0.47, 0.755);
    const reach = extend * (1 - pull);
    const sweep = Math.sin(Math.PI * reach);
    const over = beat(t, 0.67, 0.83);
    const wobble = alternate ? beat(t, 0.76, 0.87) : 0;
    const nod = beat(t, 0.89, 0.988);
    const ears = beat(t, 0.72, 0.84) - 0.48 * beat(t, 0.82, 0.92);
    const horns = beat(t, 0.746, 0.857) - 0.43 * beat(t, 0.842, 0.935);
    const inspect = alternate ? beat(t, 0.84, 0.948) : 0;
    const emphasis = smooth(t, 0, 0.22) * (1 - smooth(t, 0.87, 1));
    rig.head.scale.setScalar(1 + closeUp * emphasis);
    rig.head.rotation.set(
      0,
      -0.12 + (side < 0 ? -1.05 : 0.31) * extend * (1 - smooth(t, 0.85, 0.99)),
      -side * (0.22 * measure + 0.24 * reach - 0.33 * over + 0.36 * wobble + 0.16 * inspect) - 0.29 * nod,
    );
    rig.expression(
      side * (measure + reach) + inspect * 0.48,
      beat(t, 0.3, 0.439),
      0.25 * measure - 0.23 * reach + (alternate ? 0.9 : 0.54) * ears,
      -side * (alternate ? 0.83 : 0.5) * horns,
    );

    // Solve in pixels from the rotated lips. The hooves never follow the card.
    rig.head.position.set(rest.x, rest.y, 0.08);
    rig.grip.getWorldPosition(marker);
    anchor.set(marker.x, marker.y);
    point.copy(anchor).lerp(target, reach);
    point.x += scale * side * (-0.2 * measure - (alternate ? 0.7 : 0.45) * over + 0.39 * wobble);
    point.y += arch * sweep + scale * (0.105 * measure - 0.12 * over - 0.12 * inspect - 0.105 * nod);
    const hang = side * (0.26 * beat(t, 0.46, 0.72) - 0.17 * over);
    const tilt = alternate ? side * 0.33 * smooth(t, 0.68, 0.78) * (1 - smooth(t, 0.837, 0.915)) : 0;
    const angle = hang + tilt;
    const shrink = 1 - 0.7 * smooth(t, 0.915, 0.997);
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    edge.set((cos * corner.x - sin * corner.y) * shrink, (sin * corner.x + cos * corner.y) * shrink);
    if (t >= 0.405) {
      const extentX = shrink * (halfW * Math.abs(cos) + halfH * Math.abs(sin));
      const extentY = shrink * (halfH * Math.abs(cos) + halfW * Math.abs(sin));
      point.x = MathUtils.clamp(point.x, extentX + edge.x, width - extentX + edge.x);
      point.y = MathUtils.clamp(point.y, -height + extentY + edge.y, -extentY + edge.y);
    }
    tip.set(rest.x + (point.x - marker.x) / scale, rest.y + (point.y - marker.y) / scale);
    rig.shape(
      tip,
      -side * (0.12 + reach * 0.2),
      (reach * stageLift) / scale + sweep * 0.14,
      side * (over * 0.43 - wobble * 0.57),
      closeUp * emphasis * 0.78,
      min,
      max,
    );
    const cx = t < 0.405 ? source.x : point.x - edge.x;
    const cy = t < 0.405 ? source.y : point.y - edge.y;
    card.style.transform = `translate3d(${cx - source.x}px,${source.y - cy}px,0) rotate(${-angle}rad) scale(${shrink})`;
    card.style.opacity = String(1 - smooth(t, 0.932, 0.997));
  };
}

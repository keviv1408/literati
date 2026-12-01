import { Group, Vector2, Vector3 } from 'three';
import { Model, type Part, type Pose } from './geometry';

const skin = 0x329b78;
const mint = 0x81c687;
const gold = 0xf6cf69;
const segments = 18;

export function createSly(model: Model): Pose {
  const body: Part = [];
  model.oval(body, skin, [-0.06, -0.47, 0], [0.62, 0.28, 0.37], -0.08);
  model.stroke(
    body,
    mint,
    [
      [0.44, -0.42, 0.04],
      [0.27, -0.55, 0.26],
      [-0.27, -0.55, 0.27],
      [-0.53, -0.4, 0.12],
      [-0.26, -0.31, -0.07],
      [0.09, -0.34, 0],
    ],
    0.135,
    0.145,
  );
  const coil = model.finish(body);
  const tailPart: Part = [];
  model.stroke(
    tailPart,
    skin,
    [
      [-0.35, -0.44, 0],
      [-0.63, -0.54, 0.05],
      [-0.83, -0.39, 0.09],
      [-0.74, -0.24, 0.1],
    ],
    0.13,
    0.025,
  );
  const tail = model.finish(tailPart);
  for (let i = 0; i < segments; i++) {
    const part: Part = [];
    model.oval(part, i % 5 === 2 ? mint : skin, [0, 0, 0], [0.145, 1, 0.14]);
    model.finish(part).name = 'neck-' + i;
  }
  const head = new Group();
  head.name = 'sly-head';
  model.root.add(head);
  const face: Part = [];
  model.oval(face, skin, [0, 0.08, 0.07], [0.38, 0.25, 0.28], -0.08);
  model.oval(face, mint, [0.03, 0, 0.22], [0.34, 0.14, 0.23]);
  for (const side of [-1, 1]) {
    model.oval(face, gold, [side * 0.16, 0.18, 0.26], [0.115, 0.14, 0.055], side * 0.14);
    model.oval(face, 0x235646, [side * 0.085, 0.064, 0.43], [0.02, 0.013, 0.015]);
  }
  model.finish(face, head);
  const eyes: Part = [];
  for (const side of [-1, 1]) {
    model.oval(eyes, 0x172b33, [side * 0.16, 0.18, 0.315], [0.03, 0.084, 0.02]);
    model.oval(eyes, 0xfffbcc, [side * 0.16 - 0.009, 0.21, 0.33], [0.012, 0.015, 0.011]);
  }
  const pupils = model.finish(eyes, head);
  const mouth: Part = [];
  model.oval(mouth, 0xf2dd99, [0.025, -0.098, 0.19], [0.3, 0.083, 0.21], 0.02);
  const jaw = model.finish(mouth, head);
  const grip = new Group();
  grip.name = 'card-grip';
  grip.position.set(0.04, -0.056, 0.39);
  jaw.add(grip);
  const neck = Array.from({ length: segments }, (_, i) => model.root.getObjectByName('neck-' + i)!);
  const rest = new Vector2(0.15, 0.45);
  const target = new Vector2();
  function bend(tip: Vector2, phase: number, wave: number) {
    let x = -0.14,
      y = -0.39;
    const dx = tip.x - x,
      dy = tip.y - y;
    const len = Math.hypot(dx, dy) || 1;
    for (let i = 0; i < segments; i++) {
      const u = (i + 1) / segments;
      const bend = Math.sin(u * Math.PI * 2 + phase) * Math.sin(Math.PI * u) * wave;
      const nx = -0.14 + u * dx - (dy / len) * bend;
      const ny = -0.39 + u * dy + (dx / len) * bend;
      const part = neck[i];
      part.position.set((x + nx) / 2, (y + ny) / 2, 0.04 + u * 0.035);
      part.rotation.z = -Math.atan2(nx - x, ny - y);
      part.scale.y = Math.hypot(nx - x, ny - y) / 2 + 0.065;
      x = nx;
      y = ny;
    }
    head.position.set(tip.x, tip.y, 0.08);
  }
  model.root.userData.bend = bend;
  return (activity, phase, reaction) => {
    const shiver = Math.sin(phase * Math.PI * 4) * activity;
    pupils.position.x = activity * 0.038;
    jaw.position.y = -0.055 * Math.sin(Math.PI * Math.min(1, phase / 0.48)) * activity;
    tail.rotation.z = shiver * 0.1;
    coil.scale.set(1 + activity * 0.05, 1 - activity * 0.07, 1);
    target.copy(rest);
    if (reaction === 'giver') target.x += shiver * 0.18;
    if (reaction === 'asker') {
      target.y += 0.22 * activity;
      target.x -= 0.17 * activity;
      head.rotation.z = 0.25 * activity;
    } else head.rotation.z = 0;
    bend(target, phase * activity, 0.23);
  };
}

export function slyMotion(
  root: Group,
  pose: Pose,
  start: Vector2,
  end: Vector2,
  size: number,
  card: HTMLElement,
) {
  const scale = size / 2.28;
  const direction = end.clone().sub(start).normalize();
  const halfX = (card.offsetWidth || 48) / 2,
    halfY = (card.offsetHeight || 72) / 2;
  const edge = direction
    .clone()
    .multiplyScalar(-1 / Math.max(Math.abs(direction.x) / halfX, Math.abs(direction.y) / halfY, 0.001));
  const tip = new Vector2(),
    grip = new Vector3();
  const jaw = root.getObjectByName('card-grip')!;
  const alternate = (root.userData.alternate = !root.userData.alternate);
  return (t: number) => {
    const ease = (a: number, b: number) => {
      const u = Math.min(1, Math.max(0, (t - a) / (b - a)));
      return u * u * (3 - 2 * u);
    };
    const strike = ease(0.16, 0.44),
      pull = ease(0.48, 0.89);
    const reach = strike * (1 - pull);
    root.position.set(start.x, start.y, 0);
    root.scale.setScalar(scale);
    root.rotation.set(0, 0, 0);
    pose(Math.sin(t * Math.PI), t);
    jaw.getWorldPosition(grip);
    tip.set(
      0.15 + ((end.x + edge.x - grip.x) / scale) * reach,
      0.45 + ((end.y + edge.y - grip.y) / scale) * reach,
    );
    root.userData.bend(tip, t * Math.PI * (alternate ? 3 : 5), 0.22 + reach * 0.14);
    jaw.getWorldPosition(grip);
    const shrink = 1 - 0.82 * ease(0.82, 0.96);
    const x = t < 0.44 ? 0 : grip.x - edge.x * shrink - end.x;
    const y = t < 0.44 ? 0 : end.y - grip.y + edge.y * shrink;
    card.style.transform = `translate3d(${x}px,${y}px,0) scale(${shrink})`;
    card.style.opacity = String(1 - ease(0.84, 0.97));
  };
}

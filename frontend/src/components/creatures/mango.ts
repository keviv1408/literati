import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Vector2,
  Vector3,
} from 'three';
import { _color, Model, type Part, type Pose } from './geometry';

const fur = 0x994320;
const ginger = 0xcb692c;
const honey = 0xffb567;
const peach = 0xffce95;
const ink = 0x40251e;
const green = 0x287864;
const segments = 64;
const sides = 10;
const rigs = new WeakMap<Group, ReturnType<typeof _buildRig>>();

function _pivot(parent: Group, x: number, y: number, z: number) {
  const pivot = new Group();
  pivot.position.set(x, y, z);
  parent.add(pivot);
  return pivot;
}

function _ease(t: number, a: number, b: number) {
  return MathUtils.smoothstep(t, a, b);
}

function _tail(model: Model) {
  const count = (segments + 1) * sides;
  const tube = new BufferGeometry();
  tube.setAttribute('position', new Float32BufferAttribute(new Float32Array(count * 3), 3));
  tube.setAttribute('normal', new Float32BufferAttribute(new Float32Array(count * 3), 3));
  const indices = [];
  for (let ring = 0; ring < segments; ring++) {
    for (let j = 0; j < sides; j++) {
      const a = ring * sides + j;
      const b = ring * sides + ((j + 1) % sides);
      indices.push(a, b, a + sides, b, b + sides, a + sides);
    }
  }
  tube.setIndex(indices);
  const piece: Part = [];
  _color(piece, tube, ginger);
  const mesh = model.finish(piece);
  mesh.frustumCulled = false;
  const geometry = mesh.geometry;
  const points = Array.from({ length: segments + 1 }, () => new Vector3());
  const color = geometry.getAttribute('color');
  const pos = geometry.getAttribute('position');
  const norm = geometry.getAttribute('normal');
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const light = _ease(u, 0.78, 0.94);
    for (let j = 0; j < sides; j++) {
      color.setXYZ(
        i * sides + j,
        MathUtils.lerp(0.48, 1, light),
        MathUtils.lerp(0.13, 0.55, light),
        MathUtils.lerp(0.032, 0.16, light),
      );
    }
  }
  const base = new Vector3();
  const idleEnd = new Vector3();
  const center = new Vector3();
  const entry = new Vector3();
  const axis = new Vector2();
  return function draw(
    hip: Vector3,
    grip: Vector2,
    reach: number,
    wrap: number,
    bearing: Vector2,
    side: number,
    wave: number,
    radius: number,
  ) {
    base.copy(hip);
    idleEnd.set(side * 0.76, 0.03 + wave * 0.05, -0.13);
    center.set(grip.x, grip.y, 0.68).lerp(idleEnd, 1 - reach);
    axis.set(side, -0.12).lerp(bearing, reach);
    if (axis.lengthSq() < 0.01) axis.set(0, -1);
    axis.normalize();
    const r = MathUtils.lerp(0.19, radius, reach);
    entry.set(center.x - r * axis.y, center.y + r * axis.x, center.z);
    const dx = entry.x - base.x;
    const dy = entry.y - base.y;
    const arch = (0.36 + Math.min(1.25, Math.hypot(dx, dy) * 0.12)) * (0.8 + 0.2 * wave);
    const length = Math.hypot(dx, dy) || 1;
    const bow = Math.min(2.3, length * 0.19) * reach * (0.8 + wave * 0.2);
    const split = 48;
    for (let i = 0; i <= segments; i++) {
      const p = points[i];
      if (i <= split) {
        const u = i / split;
        const v = 1 - u;
        const a = 3 * v * v * u;
        const b = 3 * v * u * u;
        p.set(
          v * v * v * base.x +
            a * (base.x + side * arch) +
            b * (entry.x - axis.x * arch) +
            u * u * u * entry.x,
          v * v * v * base.y + a * (base.y - 0.4) + b * (entry.y - axis.y * arch) + u * u * u * entry.y,
          MathUtils.lerp(base.z, entry.z, u),
        );
        const bend = Math.sin(Math.PI * u) ** 2 * bow;
        p.x -= (dy / length) * bend;
        p.y += (dx / length) * bend;
      } else {
        const u = (i - split) / (segments - split);
        const angle = u * MathUtils.lerp(1.55, 5.0, wrap);
        const radial = r * (1 - 0.37 * u);
        p.set(
          center.x + radial * (axis.x * Math.sin(angle) - axis.y * Math.cos(angle)),
          center.y + radial * (axis.y * Math.sin(angle) + axis.x * Math.cos(angle)),
          center.z + u * 0.04 - reach * 0.26 * Math.sin(angle),
        );
      }
    }
    for (let i = 0; i <= segments; i++) {
      const before = points[Math.max(0, i - 1)];
      const after = points[Math.min(segments, i + 1)];
      const tangent = Math.atan2(after.y - before.y, after.x - before.x);
      const thickness =
        (0.13 - 0.065 * (i / segments) - 0.059 * _ease(i, segments - 2, segments)) * (1 + 0.24 * reach);
      for (let j = 0; j < sides; j++) {
        const theta = (j * Math.PI * 2) / sides;
        const nx = -Math.sin(tangent) * Math.cos(theta);
        const ny = Math.cos(tangent) * Math.cos(theta);
        const nz = Math.sin(theta);
        const k = i * sides + j;
        norm.setXYZ(k, nx, ny, nz);
        pos.setXYZ(
          k,
          points[i].x + nx * thickness,
          points[i].y + ny * thickness,
          points[i].z + nz * thickness,
        );
      }
    }
    pos.needsUpdate = norm.needsUpdate = true;
    geometry.boundingBox = geometry.boundingSphere = null;
  };
}

function _buildRig(model: Model) {
  const hips = _pivot(model.root, 0, -0.38, 0);
  const torso = _pivot(hips, 0, 0, 0);
  const skull = _pivot(torso, 0, 0.74, 0.02);
  const body: Part = [];
  model.oval(body, fur, [0, 0.11, 0], [0.32, 0.38, 0.26]);
  model.oval(body, honey, [0, 0.09, 0.19], [0.21, 0.27, 0.12]);
  for (const side of [-1, 1]) {
    model.oval(body, ginger, [0.23 * side, -0.12, 0], [0.15, 0.19, 0.18], side * -0.4);
    model.oval(body, peach, [0.25 * side, -0.27, 0.09], [0.16, 0.083, 0.19], side * 0.12);
  }
  model.oval(body, green, [0, 0.37, 0], [0.3, 0.09, 0.22], 0.09);
  model.oval(body, 0x4fa575, [-0.27, 0.28, 0.13], [0.09, 0.16, 0.06], -0.58);
  model.finish(body, torso);

  const face: Part = [];
  model.oval(face, fur, [0, 0, 0], [0.425, 0.4, 0.31]);
  for (const side of [-1, 1]) {
    model.oval(face, ginger, [side * 0.4, 0.01, -0.01], [0.19, 0.205, 0.11], side * -0.2);
    model.oval(face, 0xe59563, [side * 0.44, 0.015, 0.08], [0.108, 0.133, 0.047], side * -0.2);
    model.oval(face, honey, [side * 0.158, 0.047, 0.207], [0.215, 0.238, 0.13], side * -0.25);
    model.oval(face, 0xfff3d5, [side * 0.157, 0.079, 0.317], [0.094, 0.109, 0.048]);
    model.stroke(
      face,
      ink,
      [
        [side * 0.09, 0.222, 0.289],
        [side * 0.157, 0.237, 0.282],
        [side * 0.231, 0.202, 0.267],
      ],
      0.022,
      0.012,
    );
  }
  model.oval(face, peach, [0, -0.126, 0.251], [0.265, 0.146, 0.132]);
  model.oval(face, ink, [0, -0.062, 0.379], [0.086, 0.045, 0.041]);
  model.oval(face, ginger, [-0.09, 0.36, 0], [0.084, 0.137, 0.097], 0.53);
  model.oval(face, ginger, [0.013, 0.37, 0.015], [0.075, 0.122, 0.09], 0.38);
  model.finish(face, skull);
  const eyes: Part = [];
  for (const s of [-1, 1]) {
    model.oval(eyes, ink, [s * 0.157, 0.078, 0.361], [0.049, 0.066, 0.027]);
    model.oval(eyes, 0xfffdea, [s * 0.157 - 0.014, 0.102, 0.381], [0.014, 0.017, 0.009]);
  }
  const pupils = model.finish(eyes, skull);
  const mouth: Part = [];
  model.oval(mouth, ink, [0, 0, 0], [0.119, 0.054, 0.024]);
  model.oval(mouth, 0xffedc5, [0, 0.022, 0.015], [0.09, 0.018, 0.014], 0.07);
  for (const side of [-1, 1]) {
    model.stroke(
      mouth,
      ink,
      [
        [side * 0.06, -0.025, 0.008],
        [side * 0.112, 0.004, 0],
        [side * 0.151, 0.045, -0.015],
      ],
      0.022,
      0.011,
    );
  }
  const grin = model.finish(mouth, skull);
  grin.position.set(0, -0.171, 0.371);

  const arms = [-1, 1].map((side) => {
    const shoulder = _pivot(torso, side * 0.255, 0.29, 0.06);
    const arm: Part = [];
    model.stroke(
      arm,
      ginger,
      [
        [0, 0, 0],
        [side * 0.12, -0.095, 0.02],
        [side * 0.16, -0.23, 0.11],
        [side * 0.12, -0.32, 0.2],
      ],
      0.097,
      0.073,
    );
    model.finish(arm, shoulder);
    const wrist = _pivot(shoulder, side * 0.12, -0.32, 0.2);
    const hand: Part = [];
    model.oval(hand, peach, [0, 0, 0], [0.102, 0.105, 0.065]);
    model.oval(hand, 0xf0a56c, [0, 0.004, 0.056], [0.063, 0.06, 0.013]);
    for (let f = 0; f < 3; f++)
      model.oval(hand, honey, [(f - 1) * 0.061, -0.086, 0.012], [0.036, 0.066, 0.036], (f - 1) * 0.18);
    model.oval(hand, honey, [-side * 0.085, -0.015, 0.035], [0.048, 0.069, 0.039], -side * 0.65);
    model.finish(hand, wrist);
    return { side, shoulder, wrist };
  });
  return { hips, torso, skull, pupils, grin, arms, drawTail: _tail(model), alternate: false };
}

export function createMango(model: Model): Pose {
  const rig = _buildRig(model);
  rigs.set(model.root, rig);
  const hip = new Vector3();
  const tip = new Vector2();
  const right = new Vector2(1, 0);
  const pose: Pose = (a, t, role) => {
    const wave = Math.sin(Math.PI * 4 * t);
    const giver = role === 'giver';
    rig.hips.rotation.set(0, 0, 0);
    rig.torso.rotation.set(0, 0, (giver ? wave * 0.1 : -0.17) * a);
    rig.skull.rotation.set(0, giver ? wave * a * 0.56 : 0, giver ? 0 : -0.24 * a);
    rig.pupils.position.set(wave * a * 0.032, -0.013 * a, 0);
    rig.grin.scale.y = 0.35 + 0.65 * a;
    for (const { side, shoulder, wrist } of rig.arms) {
      shoulder.rotation.x = 0;
      shoulder.rotation.z = side * (0.12 + a * (giver ? 1.5 : 0.65));
      wrist.rotation.z = side * 0.3 * a;
    }
    hip.set(0.14, -0.43, -0.12);
    rig.drawTail(hip, tip, 0, 1, right, 1, wave * a, 0.19);
  };
  return pose;
}

export function mangoPortraitPose(root: Group, t: number, entrance: boolean) {
  const rig = rigs.get(root)!;
  const a = Math.sin(Math.PI * t);
  rig.arms[1].shoulder.rotation.z = 0.12 + a * (2.7 + 0.28 * Math.sin(6 * Math.PI * t));
  rig.arms[0].shoulder.rotation.z = -0.12 - a * 0.55;
  rig.skull.rotation.z = a * 0.21;
  rig.grin.scale.y = 0.6 + 0.75 * a;
  if (entrance) {
    rig.hips.position.y = -0.38 + 0.36 * Math.sin(Math.PI * _ease(t, 0.03, 0.62));
    rig.torso.rotation.z = -0.26 * Math.sin(Math.PI * 2 * _ease(t, 0, 0.8));
    rig.hips.rotation.y = -1.55 * (1 - _ease(t, 0, 0.42));
  }
}

export function mangoMotion(
  root: Group,
  home: Vector2,
  source: Vector2,
  size: number,
  card: HTMLElement,
  width: number,
  height: number,
  effects: Group,
) {
  const rig = rigs.get(root)!;
  const alternate = (rig.alternate = !rig.alternate);
  let mask = effects.getObjectByName('mango-card-depth');
  if (!mask) {
    // The DOM paints the card face; its depth hides the tail's far side and Mango's belly behind it.
    mask = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ colorWrite: false }));
    mask.name = 'mango-card-depth';
    mask.renderOrder = -1;
    effects.add(mask);
  }
  const line = source.clone().sub(home).normalize();
  const side = line.x < 0 ? -1 : 1;
  const half = new Vector2((card.offsetWidth || 48) / 2, (card.offsetHeight || 72) / 2);
  const edge =
    Math.abs(line.x) * half.y > Math.abs(line.y) * half.x
      ? new Vector2(-side * half.x, half.y * 0.15)
      : new Vector2(side * half.x * 0.3, -Math.sign(line.y || 1) * half.y);
  const towardCard = new Vector2(
    -Math.sign(edge.x) * Number(Math.abs(edge.x) === half.x),
    -Math.sign(edge.y) * Number(Math.abs(edge.y) === half.y),
  );
  const scale = size / 2.28;
  const performanceScale = Math.max(size * 1.47, 72) / 2.28;
  const hip = new Vector3(),
    palm = new Vector3(),
    local = new Vector3();
  const center = new Vector2(),
    release = new Vector2(),
    catchAt = new Vector2(),
    contact = new Vector2();
  const direction = new Vector2(),
    zero = new Vector2();
  return (t: number) => {
    const look = _ease(t, 0, 0.11) * (1 - _ease(t, 0.78, 0.94));
    const show = _ease(t, 0.045, 0.175) * (1 - _ease(t, 0.45, 0.7));
    const turn = _ease(t, 0.135, 0.27) * (1 - _ease(t, 0.6, 0.82));
    const reach = _ease(t, 0.22, 0.415);
    const wrap = _ease(t, 0.39, 0.5);
    const pull = _ease(t, 0.5, 0.735);
    const flip = _ease(t, 0.735, 0.865);
    const catchPose = _ease(t, 0.63, 0.84) * (1 - _ease(t, 0.95, 1));
    const weight = Math.sin(Math.PI * _ease(t, 0.47, 0.74));
    const recovery = Math.sin(Math.PI * _ease(t, 0.865, 0.985));
    const onStage = _ease(t, 0, 0.19) * (1 - _ease(t, 0.94, 1));
    const actingScale = MathUtils.lerp(scale, performanceScale, onStage);
    const heldScale = Math.min(1, (actingScale * 0.69) / (2 * half.x));
    root.scale.setScalar(actingScale);
    const inset = MathUtils.clamp((width / 2 - home.x) * 0.24, -size * 1.18, size * 1.18);
    root.position.set(
      home.x + inset * onStage + line.x * weight * size * 0.105,
      home.y + line.y * weight * size * 0.105,
      0,
    );
    root.rotation.set(0, 0, 0);
    rig.hips.position.set(0, -0.38, 0);
    rig.hips.rotation.set(0, -side * turn * 0.68, 0);
    rig.torso.rotation.set(
      0.24 * weight,
      0.15 * side * turn,
      -side * (0.54 * weight - 0.28 * Math.sin(Math.PI * flip)),
    );
    rig.skull.rotation.set(
      -0.17 * line.y * look,
      side * 0.45 * look,
      side * (weight * 0.22 + (alternate ? 0.3 : -0.15) * recovery),
    );
    rig.pupils.position.set(
      line.x * look * 0.038,
      line.y * look * 0.029 + 0.025 * Math.sin(Math.PI * flip),
      0,
    );
    rig.grin.scale.set(0.78 + 0.36 * catchPose, 0.3 + 0.55 * weight + 1.02 * _ease(t, 0.855, 0.91), 1);
    for (const { side: arm, shoulder, wrist } of rig.arms) {
      shoulder.rotation.x = -0.92 * catchPose;
      shoulder.rotation.z =
        arm * (0.13 + 1.68 * show - 0.44 * catchPose + (alternate ? 0.17 : 0.4) * recovery);
      wrist.rotation.z = arm * (-0.28 * show + 0.33 * catchPose);
    }
    root.updateMatrixWorld(true);
    release.set(root.position.x + side * actingScale * 1.35, root.position.y + actingScale * 0.08);
    release.x = MathUtils.clamp(release.x, half.x * heldScale + 3, width - half.x * heldScale - 3);
    release.y = MathUtils.clamp(release.y, -height + half.y * heldScale + 3, -half.y * heldScale - 3);
    center.copy(source).lerp(release, pull);
    center.y += Math.sin(Math.PI * pull) * scale * 0.48;

    rig.arms[0].wrist.getWorldPosition(palm);
    catchAt.set(palm.x, palm.y);
    rig.arms[1].wrist.getWorldPosition(palm);
    catchAt.set((catchAt.x + palm.x) / 2, (catchAt.y + palm.y) / 2);
    catchAt.y -= half.y * heldScale * 0.78;
    center.lerp(catchAt, flip);
    center.y +=
      Math.min(actingScale * (alternate ? 1.62 : 1.28), Math.max(0, -release.y - half.y * heldScale)) *
      Math.sin(Math.PI * flip);
    const roll =
      side * (0.2 * Math.sin(Math.PI * pull) + (alternate ? 0.32 : -0.26) * Math.sin(Math.PI * flip));
    const cardScale = MathUtils.lerp(MathUtils.lerp(1, Math.max(heldScale, 0.56), pull), heldScale, flip);
    card.style.transform = `translate3d(${center.x - source.x}px,${source.y - center.y}px,0) rotate(${-roll}rad) scale(${cardScale}) rotateX(${-360 * flip}deg)`;
    card.style.opacity = String(1 - _ease(t, 0.95, 0.995));
    mask.visible = t >= 0.39 && t <= 0.97;
    mask.position.set(center.x, center.y, actingScale * MathUtils.lerp(0.61, 0.34, flip));
    mask.scale.set(
      half.x * 2 * cardScale,
      half.y * 2 * cardScale * Math.abs(Math.cos(2 * Math.PI * flip)),
      1,
    );
    mask.rotation.z = roll;

    contact.copy(edge).multiplyScalar(cardScale).rotateAround(zero, roll).add(center);
    direction.copy(towardCard).rotateAround(zero, roll);
    local.set(contact.x, contact.y, 0);
    root.worldToLocal(local);
    contact.set(local.x, local.y);
    hip.set(MathUtils.lerp(0.14, side * 0.19, turn), 0, -0.16);
    rig.hips.localToWorld(hip);
    root.worldToLocal(hip);
    const withdraw = 1 - _ease(t, 0.735, 0.87);
    const tailSide = MathUtils.lerp(1, side, turn);
    rig.drawTail(
      hip,
      contact,
      reach * withdraw,
      1 - _ease(t, 0.18, 0.33) + wrap * withdraw + (1 - withdraw),
      direction,
      tailSide,
      Math.sin(t * 2 * Math.PI) * (alternate ? 1 : -1),
      Math.min(0.42, ((half.x * cardScale) / actingScale) * 0.58),
    );
  };
}

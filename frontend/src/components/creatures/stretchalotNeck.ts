import {
  BufferGeometry,
  Color,
  DataTexture,
  DynamicDrawUsage,
  Float32BufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  RepeatWrapping,
  SRGBColorSpace,
  Vector2,
} from 'three';
import { _color, type Model, type Part } from './geometry';

const shoulder = new Vector2(0.16, -0.45);

function _coat() {
  const size = 128;
  const columns = 6,
    rows = 8;
  const ink = [0x99552b, 0xac642c, 0x884627, 0xb27138].map((hex) => new Color(hex));
  const gold = new Color(0xe9a842);
  const sites = Array.from({ length: rows * columns }, (_, i) => ({
    x: (i % columns) + 0.5 + 0.23 * Math.sin(i * 75.31),
    y: Math.floor(i / columns) + 0.5 + 0.22 * Math.cos(i * 49.13),
  }));
  const pixels = new Uint8Array(size * size * 4);
  const color = new Color();
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let first = Infinity,
        second = Infinity,
        patch = 0;
      for (const [i, site] of sites.entries()) {
        const dx = Math.abs((x / size) * columns - site.x);
        const dy = Math.abs((y / size) * rows - site.y);
        const d = Math.min(dx, columns - dx) ** 2 + Math.min(dy, rows - dy) ** 2;
        if (d < first) {
          second = first;
          first = d;
          patch = i;
        } else second = Math.min(d, second);
      }
      const edge = Math.sqrt(second) - Math.sqrt(first);
      color
        .copy(gold)
        .lerp(ink[patch % ink.length], Math.min(1, Math.max(0, (edge - 0.1) * 17)))
        .convertLinearToSRGB();
      const index = (y * size + x) * 4;
      pixels[index] = color.r * 255;
      pixels[index + 1] = color.g * 255;
      pixels[index + 2] = color.b * 255;
      pixels[index + 3] = 255;
    }
  }
  const texture = new DataTexture(pixels, size, size);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export function createStretchalotNeck(model: Model) {
  const sections = 48,
    sides = 16;
  const vertices = (sections + 1) * (sides + 1);
  const surface = new BufferGeometry();
  const indices: number[] = [];
  for (let i = 0; i < sections; i++) {
    for (let j = 0; j < sides; j++) {
      const a = i * (sides + 1) + j,
        b = a + 1;
      indices.push(a, b, a + sides + 1, b, b + sides + 1, a + sides + 1);
    }
  }
  surface.setIndex(indices);
  surface.setAttribute('position', new Float32BufferAttribute(new Float32Array(vertices * 3), 3));
  surface.setAttribute('normal', new Float32BufferAttribute(new Float32Array(vertices * 3), 3));
  const part: Part = [];
  _color(part, surface, 0xffffff);
  const tube = model.finish(part);
  tube.frustumCulled = false;
  const coat = _coat();
  const material = new MeshStandardMaterial({ map: coat, roughness: 0.52 });
  tube.material = material;
  tube.geometry.addEventListener('dispose', () => {
    coat.dispose();
    material.dispose();
  });
  const positions = tube.geometry.getAttribute('position') as Float32BufferAttribute;
  const normals = tube.geometry.getAttribute('normal') as Float32BufferAttribute;
  const uv = new Float32BufferAttribute(new Float32Array(vertices * 2), 2);
  tube.geometry.setAttribute('uv', uv);
  for (const attribute of [positions, normals, uv]) attribute.setUsage(DynamicDrawUsage);
  const rings = Array.from({ length: sides + 1 }, (_, j) => ({
    side: Math.sin((j * Math.PI * 2) / sides),
    front: Math.cos((j * Math.PI * 2) / sides),
  }));

  return function bend(end: Vector2, c1: Vector2, c2: Vector2, thickness: number) {
    let length = 0,
      lastX = shoulder.x,
      lastY = shoulder.y;
    for (let i = 0; i <= sections; i++) {
      const u = i / sections,
        v = 1 - u;
      const x = v * v * v * shoulder.x + 3 * v * v * u * c1.x + 3 * v * u * u * c2.x + u * u * u * end.x;
      const y = v * v * v * shoulder.y + 3 * v * v * u * c1.y + 3 * v * u * u * c2.y + u * u * u * end.y;
      const dx = v * v * (c1.x - shoulder.x) + 2 * v * u * (c2.x - c1.x) + u * u * (end.x - c2.x);
      const dy = v * v * (c1.y - shoulder.y) + 2 * v * u * (c2.y - c1.y) + u * u * (end.y - c2.y);
      const tangent = Math.hypot(dx, dy) || 1;
      const radius = (0.168 - 0.059 * u) * (1 + thickness * Math.sin(Math.PI * u * 0.76));
      length += Math.hypot(x - lastX, y - lastY);
      lastX = x;
      lastY = y;
      for (let j = 0; j <= sides; j++) {
        const { side, front } = rings[j];
        const k = i * (sides + 1) + j;
        const nx = (side * dy) / tangent,
          ny = (-side * dx) / tangent;
        positions.setXYZ(k, x + nx * radius, y + ny * radius, 0.07 + front * radius);
        normals.setXYZ(k, nx, ny, front);
        // Measuring the coat along the arc keeps the patches legible on a cross-table reach.
        uv.setXY(k, j / sides, length / (1.85 + 1.85 * thickness));
      }
    }
    uv.needsUpdate = normals.needsUpdate = positions.needsUpdate = true;
  };
}

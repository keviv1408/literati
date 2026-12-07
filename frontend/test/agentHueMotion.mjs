import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Matrix4, Vector2 } from 'three';
import { agentHueMotion, createAgentHue } from '../src/components/creatures/agentHue.ts';
import { Model } from '../src/components/creatures/geometry.ts';
import { createRetrievalLimb } from '../src/components/creatures/retrievalLimb.ts';

for (const [x, y] of [[42, 95], [340, 90], [45, 490], [341, 497]]) {
  test(`the pad stays on the rotated card edge from seat (${x}, ${y})`, () => {
    const home = new Vector2(x, -y);
    const source = new Vector2(390 - x, y - 590);
    const model = new Model();
    const rig = createAgentHue(model);
    const limb = createRetrievalLimb('tongue');
    const pad = limb.group.children.find(child => child.isInstancedMesh);
    const card = { offsetWidth: 48, offsetHeight: 72, style: {} };
    const dir = source.clone().sub(home).normalize();
    const edge = dir.multiplyScalar(-1 / Math.max(Math.abs(dir.x) / 24, Math.abs(dir.y) / 36));
    const transform = new Matrix4();
    for (const alternate of [false, true]) {
      const draw = agentHueMotion(model.root, rig, limb, home, source, 40, card, alternate);
      for (const t of [0.35, 0.39, 0.46, 0.5, 0.59, 0.67, 0.724]) {
        draw(t);
        const values = /translate3d\(([^p]+)px,([^p]+)px,0\) rotate\(([^r]+)rad\) scale\(([^)]+)\)/.exec(card.style.transform);
        const [dx, dy, roll, scale] = values.slice(1).map(Number);
        const expected = edge.clone().rotateAround(new Vector2(), -roll).multiplyScalar(scale).add(source);
        expected.x += dx;
        expected.y -= dy;
        pad.getMatrixAt(0, transform);
        assert.ok(Math.hypot(transform.elements[12] - expected.x, transform.elements[13] - expected.y) < 0.001);
        if (t < 0.47) assert.equal(Math.hypot(dx, dy), 0);
      }
    }
    rig.dispose();
    model.dispose();
    limb.dispose();
  });
}

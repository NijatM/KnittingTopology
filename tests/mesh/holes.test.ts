import { describe, expect, it } from 'vitest';
import type { ImportedMeshData, MeshStageChain } from '../../src/core/types';
import { parseMeshFile, validateImportedMesh } from '../../src/import/mesh';
import { analyzeMesh } from '../../src/mesh/analysis';
import { fillHoles } from '../../src/mesh/holes';
import {
  NEEDS_KNIT_SCALE,
  newStage,
  recipeSignature,
  runStageChain,
  validateMeshStageChain,
} from '../../src/mesh/stages';
import { boundaryLoops } from '../../src/mesh/topology';
import { grid, type TestMesh } from './fixtures';

// All meshes here are synthetic analytic constructions; none is measured or downloaded.
const N = 40,
  SIZE = 0.2; // a 200 mm sheet with 5 mm cells
type Remove = (x: number, y: number) => boolean;
function sheet(remove: Remove, uvs = false): TestMesh {
  const g = grid(N, SIZE),
    indices: number[] = [];
  for (let t = 0; t < g.indices.length / 3; t++) {
    const c = [0, 1].map(
      (k) => [0, 1, 2].reduce((sum, i) => sum + g.positions[g.indices[t * 3 + i] * 3 + k], 0) / 3
    );
    if (!remove(c[0], c[1])) indices.push(...g.indices.slice(t * 3, t * 3 + 3));
  }
  return { positions: g.positions, indices, ...(uvs ? { uvs: g.uvs } : {}) };
}
const disk =
  (x0: number, y0: number, r: number): Remove =>
  (x, y) =>
    Math.hypot(x - x0, y - y0) < r;
// Hole A (radius 15 mm) at (−40, 0) mm; hole B (radius 30 mm) at (50, 30) mm.
const twoHoles = () => sheet((x, y) => disk(-0.04, 0, 0.015)(x, y) || disk(0.05, 0.03, 0.03)(x, y));
const loopsOf = (m: TestMesh) => boundaryLoops(m.indices, m.positions.length / 3);
/** Loop numbers by diameter: [hole A, hole B, outer square]. */
function ranked(m: TestMesh) {
  const r = fillHoles(m, { multiplier: 3, fill: [], keep: [] });
  return r.holes
    .map((h, i) => [h.diameterM, i])
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1]);
}

describe('hole classification and filling', () => {
  it('suggests holes below 3 × knit scale and fills them manifold and in plane', () => {
    const m = twoHoles(),
      [a, b, outer] = ranked(m),
      r = fillHoles(m, { knitScaleM: 0.015, multiplier: 3, fill: [], keep: [] });
    expect(r.holes).toHaveLength(3);
    expect(r.holes[a].suggested).toBe(true);
    expect(r.holes[a].diameterM).toBeLessThan(0.045);
    expect(r.holes[b].suggested).toBe(false);
    expect(r.holes[outer].suggested).toBe(false);
    expect(r.holes.map((h) => h.status)).toEqual(
      r.holes.map((_, i) => (i === a ? 'filled' : 'kept'))
    );
    expect(r.holes[outer].perimeterM).toBeCloseTo(0.8, 9);
    expect(r.newTriangles).toBeGreaterThan(0);
    const s = analyzeMesh(r.mesh.positions, r.mesh.indices);
    expect(s.inconsistentEdges).toBe(0);
    expect(s.nonManifoldEdges).toBe(0);
    expect(loopsOf(r.mesh)).toHaveLength(2);
    for (let i = m.positions.length + 2; i < r.mesh.positions.length; i += 3)
      expect(Math.abs(r.mesh.positions[i])).toBeLessThan(1e-9);
  });

  it('suggests nothing without a knit scale but fills requested holes; keep wins', () => {
    const m = twoHoles(),
      [a, b] = ranked(m),
      none = fillHoles(m, { multiplier: 3, fill: [], keep: [] });
    expect(none.holes.every((h) => !h.suggested && h.status === 'kept')).toBe(true);
    expect(none.mesh.indices).toEqual(m.indices);
    expect(none.mesh.positions).toEqual(m.positions);
    const asked = fillHoles(m, { multiplier: 3, fill: [b], keep: [] });
    expect(asked.holes[b].status).toBe('filled');
    expect(asked.holes[a].status).toBe('kept');
    const kept = fillHoles(m, { knitScaleM: 0.015, multiplier: 3, fill: [a], keep: [a] });
    expect(kept.holes[a]).toMatchObject({ suggested: true, fill: false, status: 'kept' });
    expect(kept.newTriangles).toBe(0);
  });

  it('leaves pinched loops, crossing patches and UVs honest', () => {
    // Two removed cells touching at one corner vertex form a pinched boundary.
    const cell =
      (ci: number, cj: number): Remove =>
      (x, y) =>
        x > (ci / N - 0.5) * SIZE &&
        x < ((ci + 1) / N - 0.5) * SIZE &&
        y > (cj / N - 0.5) * SIZE &&
        y < ((cj + 1) / N - 0.5) * SIZE;
    const pinched = sheet((x, y) => cell(10, 10)(x, y) || cell(11, 11)(x, y)),
      p = fillHoles(pinched, { knitScaleM: 0.015, multiplier: 3, fill: [], keep: [] });
    expect(p.holes.filter((h) => h.status === 'not-simple').length).toBeGreaterThan(0);
    expect(p.holes.some((h) => h.status === 'filled')).toBe(false);
    expect(p.mesh.indices).toEqual(pinched.indices);

    // A small upright sheet stands inside hole A without touching the holed sheet.
    const m = twoHoles(),
      [a] = ranked(m),
      base = m.positions.length / 3,
      crossed: TestMesh = {
        positions: [
          ...m.positions,
          ...[-0.004, 0.004].flatMap((y) => [-0.01, 0.01].flatMap((z) => [-0.04, y, z])),
        ],
        indices: [...m.indices, base, base + 2, base + 3, base, base + 3, base + 1],
      };
    expect(analyzeMesh(crossed.positions, crossed.indices).boundaryEdges).toBeGreaterThan(0);
    const c = fillHoles(crossed, { knitScaleM: 0.015, multiplier: 3, fill: [], keep: [] });
    expect(c.holes[a].status).toBe('intersecting');

    const withUv = sheet(disk(-0.04, 0, 0.015), true),
      u = fillHoles(withUv, { knitScaleM: 0.015, multiplier: 3, fill: [], keep: [] });
    expect(u.newTriangles).toBeGreaterThan(0);
    expect(u.uvsDropped).toBe(true);
    expect(u.mesh.uvs).toBeUndefined();
  });
});

function imported(m: TestMesh): ImportedMeshData {
  const text = [
    ...Array.from(
      { length: m.positions.length / 3 },
      (_, v) =>
        `v ${m.positions
          .slice(v * 3, v * 3 + 3)
          .map((x) => x * 1000)
          .join(' ')}`
    ),
    ...Array.from(
      { length: m.indices.length / 3 },
      (_, t) =>
        `f ${m.indices
          .slice(t * 3, t * 3 + 3)
          .map((v) => v + 1)
          .join(' ')}`
    ),
  ].join('\n');
  return parseMeshFile(new TextEncoder().encode(text).buffer as ArrayBuffer, {
    name: 'holes.obj',
    format: 'obj',
    unit: 'mm',
  }).mesh;
}

describe('hole stage and knit scale', () => {
  const root = imported(twoHoles()),
    stage = newStage('holes', root);
  it('runs with the chain knit scale and reports world-placed holes', () => {
    const run = runStageChain(root, [stage], { knitScaleM: 0.015 }),
      summary = run.summaries[0];
    expect(summary.holes).toHaveLength(3);
    expect(summary.outputTriangles).toBeGreaterThan(summary.inputTriangles);
    const a = summary.holes!.find((h) => h.status === 'filled')!;
    expect(a.center[0]).toBeCloseTo(-0.04, 2);
    expect(a.center[1]).toBeCloseTo(0, 2);
    const again = runStageChain(root, [stage], { knitScaleM: 0.015 });
    expect(again.mesh.positions).toEqual(run.mesh.positions);
    expect(again.mesh.indices).toEqual(run.mesh.indices);

    const unset = runStageChain(root, [stage]);
    expect(unset.mesh).toBe(root);
    expect(unset.summaries[0].notes).toContain(NEEDS_KNIT_SCALE);
  });

  it('signs the knit scale only while a gauge-dependent stage is enabled', () => {
    expect(recipeSignature(root, [], 0.015)).toBe(recipeSignature(root, []));
    expect(recipeSignature(root, [stage], 0.015)).not.toBe(recipeSignature(root, [stage]));
    expect(recipeSignature(root, [stage], 0.015)).not.toBe(recipeSignature(root, [stage], 0.02));
    const off = { ...stage, enabled: false };
    expect(recipeSignature(root, [off], 0.015)).toBe(recipeSignature(root, [off]));
  });

  it('validates the saved knit scale', () => {
    const chain = (knitScaleM?: number): MeshStageChain => ({
      version: 1,
      root,
      stages: [stage],
      resultSignature: recipeSignature(root, [stage], knitScaleM),
      ...(knitScaleM !== undefined ? { knitScaleM } : {}),
    });
    expect(validateMeshStageChain(chain(0.015), root, validateImportedMesh).knitScaleM).toBe(0.015);
    expect(validateMeshStageChain(chain(), root, validateImportedMesh).knitScaleM).toBeUndefined();
    for (const bad of [0, 2, Number.NaN])
      expect(() =>
        validateMeshStageChain({ ...chain(), knitScaleM: bad }, root, validateImportedMesh)
      ).toThrow(/knit scale/);
  });
});

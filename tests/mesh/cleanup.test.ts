import { describe, expect, it } from 'vitest';
import { parseMeshFile } from '../../src/import/mesh';
import {
  cleanBoundary,
  cleanupMesh,
  creaseEdges,
  creaseLines,
  featureReport,
  taubinSmooth,
  type CleanupOptions,
} from '../../src/mesh/cleanup';
import {
  CLEANUP_NEEDS_KNIT_SCALE,
  newStage,
  runStageChain,
  stageDefinition,
} from '../../src/mesh/stages';
import { boundaryLoops } from '../../src/mesh/topology';
import { grid, objText, random, type TestMesh } from './fixtures';

// All meshes here are synthetic analytic constructions with seeded synthetic noise; none is
// measured or downloaded.
const crease = Math.PI / 3;
/** Grid with seeded vertical noise of amplitude `amp` on interior vertices. */
function noisyGrid(n: number, amp: number, seed = 7): TestMesh {
  const m = grid(n, 1),
    next = random(seed);
  for (let v = 0; v < m.positions.length / 3; v++) {
    const i = v % (n + 1),
      j = Math.floor(v / (n + 1));
    if (i > 0 && i < n && j > 0 && j < n) m.positions[v * 3 + 2] += amp * (next() - 0.5);
  }
  return m;
}
const rmsZ = (m: TestMesh) =>
  Math.sqrt(
    m.positions.filter((_, i) => i % 3 === 2).reduce((s, z) => s + z * z, 0) /
      (m.positions.length / 3)
  );
const moves = (a: TestMesh, b: TestMesh) =>
  Array.from({ length: a.positions.length / 3 }, (_, v) =>
    Math.hypot(
      a.positions[v * 3] - b.positions[v * 3],
      a.positions[v * 3 + 1] - b.positions[v * 3 + 1],
      a.positions[v * 3 + 2] - b.positions[v * 3 + 2]
    )
  );

/** Icosahedron subdivided `levels` times and projected to the unit sphere (outward winding). */
function icosphere(levels: number): TestMesh {
  const g = (1 + Math.sqrt(5)) / 2;
  let positions = [
    [-1, g, 0],
    [1, g, 0],
    [-1, -g, 0],
    [1, -g, 0],
    [0, -1, g],
    [0, 1, g],
    [0, -1, -g],
    [0, 1, -g],
    [g, 0, -1],
    [g, 0, 1],
    [-g, 0, -1],
    [-g, 0, 1],
  ].flatMap((p) => p.map((c) => c / Math.hypot(1, g)));
  let indices = [
    0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1,
    8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
  ];
  for (let level = 0; level < levels; level++) {
    const mid = new Map<string, number>(),
      next: number[] = [];
    const middle = (a: number, b: number) => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      let m = mid.get(key);
      if (m === undefined) {
        const q = [0, 1, 2].map((k) => (positions[a * 3 + k] + positions[b * 3 + k]) / 2),
          l = Math.hypot(...q);
        m = positions.length / 3;
        positions = [...positions, ...q.map((c) => c / l)];
        mid.set(key, m);
      }
      return m;
    };
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = indices.slice(t, t + 3),
        ab = middle(a, b),
        bc = middle(b, c),
        ca = middle(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    indices = next;
  }
  return { positions, indices };
}

describe('knit-scale cleanup', () => {
  it('smooths noise within the deviation bound and keeps the boundary fixed', () => {
    const input = noisyGrid(20, 0.01),
      r = taubinSmooth(input, { iterations: 10, maxDeviationM: 0.02, creaseAngleRad: crease });
    expect(rmsZ(r.mesh)).toBeLessThan(0.5 * rmsZ(input));
    const d = moves(input, r.mesh);
    expect(Math.max(...d)).toBeLessThanOrEqual(0.02 + 1e-12);
    expect(r.maxMoveM).toBeCloseTo(Math.max(...d), 12);
    const loop = boundaryLoops(input.indices, input.positions.length / 3)[0];
    for (const v of loop.vertices) expect(d[v]).toBe(0);
    const tight = taubinSmooth(input, {
      iterations: 10,
      maxDeviationM: 0.0005,
      creaseAngleRad: crease,
    });
    expect(Math.max(...moves(input, tight.mesh))).toBeLessThanOrEqual(0.0005 + 1e-12);
    expect(tight.clampedVertices).toBeGreaterThan(0);
  });

  it('moves crease vertices only along the crease', () => {
    // Sheet folded by 90° along x = 0: z = max(0, -x) style fold (x < 0 rises).
    const fold = grid(10, 1, (x) => Math.max(0, -x)),
      next = random(3);
    for (let v = 0; v < fold.positions.length / 3; v++)
      if (Math.abs(fold.positions[v * 3]) > 1e-9)
        fold.positions[v * 3 + 1] += 0.004 * (next() - 0.5);
      else fold.positions[v * 3 + 1] += 0.004 * (next() - 0.5);
    const r = taubinSmooth(fold, {
      iterations: 5,
      maxDeviationM: 0.05,
      creaseAngleRad: Math.PI / 6,
    });
    expect(r.creaseEdges).toBe(10);
    for (let v = 0; v < fold.positions.length / 3; v++)
      if (fold.positions[v * 3] === 0) {
        expect(r.mesh.positions[v * 3]).toBe(0);
        expect(r.mesh.positions[v * 3 + 2]).toBe(0);
      }
  });

  it('keeps long straight crease lines and drops noise fragments', () => {
    const fold = grid(10, 1, (x) => Math.max(0, -x));
    expect(creaseLines(fold, Math.PI / 6, 0.5).pairs).toHaveLength(20);
    const short = creaseLines(fold, Math.PI / 6, 2);
    expect(short.pairs).toHaveLength(0);
    expect(short.rawEdges).toBe(10);
    // Rough synthetic noise (amplitude 4 × edge length) makes many crease-angle edges.
    const rough = noisyGrid(20, 0.2, 5),
      raw = creaseEdges(rough, Math.PI / 3).pairs.length / 2,
      kept = creaseLines(rough, Math.PI / 3, 0.15).pairs.length / 2;
    expect(raw).toBeGreaterThan(50);
    expect(kept).toBeLessThan(0.2 * raw);
  });

  it('removes a boundary tooth and closes a boundary notch', () => {
    const sheet = grid(4, 1),
      tip = sheet.positions.length / 3;
    // Bottom row edge 0 → 1 (half-edge in triangle (0, 1, 6)); the tooth uses 1 → 0.
    sheet.positions.push(-0.375, -0.8, 0);
    sheet.indices.push(1, 0, tip);
    const r = cleanBoundary(sheet, {
      toothM: 0.35,
      maxDeviationM: 0,
      cornerAngleRad: Math.PI / 6,
      creaseAngleRad: crease,
      iterations: 0,
    });
    expect(r.teethRemoved).toBe(1);
    expect(r.notchesFilled).toBe(0);
    expect(r.mesh.indices.length / 3).toBe(32);
    expect(r.mesh.positions.length / 3).toBe(25);

    // Fan around a boundary vertex with 7 of 8 sectors: a 45° gap (surface angle 315°).
    const positions = [0, 0, 0],
      indices: number[] = [];
    for (let k = 0; k < 8; k++)
      positions.push(Math.cos((k * Math.PI) / 4), Math.sin((k * Math.PI) / 4), 0);
    for (let k = 0; k < 7; k++) indices.push(0, k + 1, k + 2);
    const notch = cleanBoundary(
      { positions, indices },
      {
        toothM: 1,
        maxDeviationM: 0,
        cornerAngleRad: Math.PI / 6,
        creaseAngleRad: crease,
        iterations: 0,
      }
    );
    expect(notch.notchesFilled).toBe(1);
    expect(notch.mesh.indices.length / 3).toBe(8);
    const loops = boundaryLoops(notch.mesh.indices, notch.mesh.positions.length / 3);
    expect(loops).toHaveLength(1);
    expect(loops[0].vertices).not.toContain(0);
  });

  it('reports creases, handles and small spikes without changing the mesh', () => {
    const fold = grid(10, 1, (x) => Math.max(0, -x)),
      report = featureReport(fold, { creaseAngleRad: Math.PI / 6, smallM: 0.01 });
    expect(report.creaseEdges).toBe(10);
    expect(report.creaseLengthM).toBeCloseTo(1, 12);
    expect(report.handles).toBe(0);
    // Torus: one handle.
    const u = 16,
      w = 8,
      positions: number[] = [],
      indices: number[] = [];
    for (let i = 0; i < u; i++)
      for (let j = 0; j < w; j++) {
        const a = (2 * Math.PI * i) / u,
          b = (2 * Math.PI * j) / w,
          r = 1 + 0.35 * Math.cos(b);
        positions.push(r * Math.cos(a), r * Math.sin(a), 0.35 * Math.sin(b));
      }
    for (let i = 0; i < u; i++)
      for (let j = 0; j < w; j++) {
        const a = i * w + j,
          b = ((i + 1) % u) * w + j,
          c = ((i + 1) % u) * w + ((j + 1) % w),
          d = i * w + ((j + 1) % w);
        indices.push(a, b, c, a, c, d);
      }
    expect(
      featureReport({ positions, indices }, { creaseAngleRad: crease, smallM: 0.01 }).handles
    ).toBe(1);
    // Needle tetrahedron: apex surface angle ≈ 0.3 rad, apex edges ≈ 1.
    const needle = {
      positions: [0, 0.0577, 0, -0.05, -0.0289, 0, 0.05, -0.0289, 0, 0, 0, 1],
      indices: [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3],
    };
    expect(featureReport(needle, { creaseAngleRad: crease, smallM: 2 }).spikes).toBe(1);
    expect(featureReport(needle, { creaseAngleRad: crease, smallM: 0.5 }).spikes).toBe(0);
  });

  it('runs the combined cleanup deterministically on an evenly sampled sphere', () => {
    const base = icosphere(3),
      next = random(11);
    for (let i = 0; i < base.positions.length; i++) base.positions[i] *= 1 + 0.01 * (next() - 0.5);
    const options: CleanupOptions = {
      iterations: 10,
      maxDeviationM: 0.02,
      creaseAngleRad: crease,
      minCreaseLineM: 0.1,
      boundary: true,
      toothM: 0.1,
      smallM: 0.1,
    };
    const a = cleanupMesh(base, options),
      b = cleanupMesh(base, options);
    expect(a.mesh).toEqual(b.mesh);
    expect(a.boundary?.teethRemoved).toBe(0);
    expect(a.mesh.indices).toEqual(base.indices);
    expect(a.features.handles).toBe(0);
    expect(Math.max(...moves(base, a.mesh))).toBeLessThanOrEqual(0.02 + 1e-12);
    const radius = (m: TestMesh) =>
      Array.from({ length: m.positions.length / 3 }, (_, v) =>
        Math.hypot(m.positions[v * 3], m.positions[v * 3 + 1], m.positions[v * 3 + 2])
      );
    // Noise is the spread of the radius (Taubin's filter keeps the overall size within ~0.2% here).
    const spread = (r: number[]) => {
      const mean = r.reduce((sum, x) => sum + x, 0) / r.length;
      return Math.sqrt(r.reduce((sum, x) => sum + (x - mean) ** 2, 0) / r.length);
    };
    // Uniform weights alone leave ~0.00085 spread on the noise-free icosphere (valence-5 vertices).
    expect(spread(radius(a.mesh))).toBeLessThan(0.6 * spread(radius(base)));
  });
});

describe('cleanup stage', () => {
  const root = parseMeshFile(
      new TextEncoder().encode(objText(noisyGrid(20, 0.01))).buffer as ArrayBuffer,
      { name: 'noisy.obj', format: 'obj', unit: 'm' }
    ).mesh,
    stage = newStage('cleanup', root);
  it('needs a knit scale and then keeps every vertex within the movement limit', () => {
    expect(stageDefinition('cleanup').usesKnitScale).toBe(true);
    const unset = runStageChain(root, [stage]);
    expect(unset.mesh).toBe(root);
    expect(unset.summaries[0].notes).toEqual([CLEANUP_NEEDS_KNIT_SCALE]);
    const run = runStageChain(root, [stage], { knitScaleM: 0.05 }),
      value = (label: string) => run.summaries[0].measures.find((m) => m.label === label)!.value;
    expect(value('Movement limit')).toBeCloseTo(0.0125, 15);
    expect(value('Largest vertex movement')).toBeLessThanOrEqual(0.0125 + 1e-12);
    expect(value('Vertices moved')).toBeGreaterThan(0);
    expect(value('Boundary teeth removed')).toBe(0);
    expect(run.mesh.indices).toEqual(root.indices);
  });
});

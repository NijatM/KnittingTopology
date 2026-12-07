import { describe, expect, it } from 'vitest';
import type { ImportedMeshData } from '../../src/core/types';
import { parseMeshFile } from '../../src/import/mesh';
import { buildEdgeTable, edgeCount } from '../../src/mesh/analysis';
import { buildTriangleBvh, measuredDeviation } from '../../src/mesh/bvh';
import { edgeLengthStats, remeshIsotropic, type RemeshOptions } from '../../src/mesh/remesh';
import { newStage, runStageChain, stageDefinition, type StageSummary } from '../../src/mesh/stages';
import { boundaryLoops, type TriMesh } from '../../src/mesh/topology';
import { grid, objText, signedVolume, sphere, type TestMesh } from './fixtures';

// All meshes here are synthetic analytic constructions; none is measured or downloaded.
const options = (targetEdgeM: number): RemeshOptions => ({
  targetEdgeM,
  iterations: 5,
  creaseAngleRad: Math.PI / 3,
  maxTriangles: 200_000,
});
function topology(mesh: TriMesh) {
  const n = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, n);
  let bad = 0;
  for (let e = 0; e < table.a.length; e++) {
    const c = edgeCount(table, e);
    if (c > 2 || (c === 2 && table.orientation[e] !== 0)) bad++;
  }
  return {
    chi: n - table.a.length + mesh.indices.length / 3,
    loops: boundaryLoops(mesh.indices, n, table),
    bad,
  };
}
function area(mesh: TestMesh) {
  let sum = 0;
  const p = mesh.positions;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t + k] * 3),
      u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]],
      v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    sum +=
      Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) /
      2;
  }
  return sum;
}
/** Unit cube centred at the origin, 12 outward triangles. */
function cube(): TestMesh {
  const positions = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ].flatMap((p) => p.map((c) => c / 2));
  const quads = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  return { positions, indices: quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]) };
}
/** Open tube of radius 1 and height 2 (z = ±1), outward winding. */
function tube(rings: number, segments: number): TestMesh {
  const positions: number[] = [],
    indices: number[] = [];
  for (let r = 0; r <= rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = (2 * Math.PI * s) / segments;
      positions.push(Math.cos(a), Math.sin(a), (2 * r) / rings - 1);
    }
  for (let r = 0; r < rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = r * segments + s,
        b = r * segments + ((s + 1) % segments),
        c = a + segments,
        d = b + segments;
      indices.push(a, b, d, a, d, c);
    }
  return { positions, indices };
}

describe('isotropic remeshing (Botsch–Kobbelt)', () => {
  it('remeshes a flat square to the target length and keeps its boundary and corners', () => {
    const input = grid(2, 1),
      r = remeshIsotropic({ positions: input.positions, indices: input.indices }, options(0.1));
    expect(r.reason).toBeNull();
    const out = r.mesh!,
      t = topology(out),
      stats = edgeLengthStats(out, 0.1);
    expect(t.bad).toBe(0);
    expect(t.chi).toBe(1);
    expect(t.loops).toHaveLength(1);
    expect(r.corners).toBe(4);
    expect(area(out)).toBeCloseTo(1, 9);
    for (let v = 0; v < out.positions.length / 3; v++)
      expect(Math.abs(out.positions[v * 3 + 2])).toBeLessThan(1e-12);
    for (const v of t.loops[0].vertices) {
      const x = out.positions[v * 3],
        y = out.positions[v * 3 + 1];
      expect(Math.min(Math.abs(Math.abs(x) - 0.5), Math.abs(Math.abs(y) - 0.5))).toBeLessThan(
        1e-12
      );
    }
    for (const [x, y] of [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ])
      expect(
        Array.from({ length: out.positions.length / 3 }).some(
          (_, v) => out.positions[v * 3] === x && out.positions[v * 3 + 1] === y
        )
      ).toBe(true);
    expect(Math.abs(stats.meanM / 0.1 - 1)).toBeLessThan(0.15);
    expect(stats.withinBand).toBeGreaterThan(0.9);
    expect(stats.valence6).toBeGreaterThan(0.6);
    expect(r.splits).toBeGreaterThan(0);
  });

  it('keeps a closed sphere closed, on the input surface and at the target length', () => {
    const input = sphere(12, 24),
      r = remeshIsotropic(input, options(0.1)),
      out = r.mesh!,
      t = topology(out),
      stats = edgeLengthStats(out, 0.1);
    expect(r.reason).toBeNull();
    expect(t.bad).toBe(0);
    expect(t.chi).toBe(2);
    expect(t.loops).toHaveLength(0);
    expect(r.creaseEdges).toBe(0);
    const d = measuredDeviation(
      Float64Array.from(out.positions),
      Uint32Array.from({ length: out.positions.length / 3 }, (_, i) => i),
      buildTriangleBvh(Float64Array.from(input.positions), input.indices)
    );
    expect(d.max).toBeLessThan(1e-9);
    expect(Math.abs(stats.meanM / 0.1 - 1)).toBeLessThan(0.15);
    expect(stats.withinBand).toBeGreaterThan(0.9);
    expect(stats.valence6).toBeGreaterThan(0.6);
    expect(signedVolume(out)).toBeGreaterThan(0);
  });

  it('keeps cube creases and corners, so the volume is unchanged', () => {
    const input = cube(),
      r = remeshIsotropic(input, options(0.15)),
      out = r.mesh!;
    expect(r.reason).toBeNull();
    expect(r.creaseEdges).toBe(12);
    expect(r.corners).toBe(8);
    expect(topology(out).chi).toBe(2);
    expect(signedVolume(out)).toBeCloseTo(1, 9);
    for (let v = 0; v < out.positions.length / 3; v++)
      expect(Math.max(...[0, 1, 2].map((k) => Math.abs(out.positions[v * 3 + k])))).toBeCloseTo(
        0.5,
        12
      );
    expect(out.indices.length / 3).toBeGreaterThan(200);
  });

  it('keeps both boundary loops of an open tube on their planes', () => {
    const r = remeshIsotropic(tube(4, 16), options(0.2)),
      out = r.mesh!,
      t = topology(out);
    expect(r.reason).toBeNull();
    expect(t.bad).toBe(0);
    expect(t.chi).toBe(0);
    expect(t.loops).toHaveLength(2);
    for (const loop of t.loops)
      for (const v of loop.vertices)
        expect(Math.abs(Math.abs(out.positions[v * 3 + 2]) - 1)).toBeLessThan(1e-12);
  });

  it('is deterministic and refuses non-manifold input and oversized targets', () => {
    const input = sphere(8, 16),
      a = remeshIsotropic(input, options(0.2)),
      b = remeshIsotropic(input, options(0.2));
    expect(a.mesh).toEqual(b.mesh);
    const fin = grid(2, 1);
    fin.positions.push(0, 0, 1);
    fin.indices.push(0, 4, 9);
    const refused = remeshIsotropic(fin, options(0.1));
    expect(refused.mesh).toBeNull();
    expect(refused.reason).toMatch(/non-manifold|orient/);
    const tooFine = remeshIsotropic(input, { ...options(0.0005), maxTriangles: 1000 });
    expect(tooFine.mesh).toBeNull();
    expect(tooFine.reason).toMatch(/more than the 1000 limit/);
  });
});

function imported(mesh: TestMesh): ImportedMeshData {
  return parseMeshFile(new TextEncoder().encode(objText(mesh)).buffer as ArrayBuffer, {
    name: 'remesh.obj',
    format: 'obj',
    unit: 'm',
  }).mesh;
}
const measure = (summary: StageSummary, label: string) =>
  summary.measures.find((m) => m.label === label)?.value;

describe('remesh stage', () => {
  it('uses the knit scale, then the bounding box, and reports measured quality', () => {
    const root = imported(sphere(12, 24)),
      stage = newStage('remesh', root),
      run = runStageChain(root, [stage], { knitScaleM: 0.1 }),
      summary = run.summaries[0];
    expect(stageDefinition('remesh').usesKnitScale).toBe(true);
    expect(summary.notes).toContain('Target edge length from the knit scale.');
    expect(measure(summary, 'Target edge length')).toBe(0.1);
    expect(measure(summary, 'Self-intersecting triangle pairs after')).toBe(0);
    expect(measure(summary, 'Measured maximum deviation (output to input)')).toBeLessThan(1e-9);
    expect(measure(summary, 'Edges within 4/5 to 4/3 of the target')).toBeGreaterThan(90);
    expect(run.mesh.indices.length).not.toBe(root.indices.length);

    // A 1 × 0.01 m strip without a knit scale: target 1% of the bounding-box diagonal.
    const strip = grid(4, 1);
    for (let v = 0; v < strip.positions.length / 3; v++) strip.positions[v * 3 + 1] *= 0.01;
    const flat = imported(strip),
      fallback = runStageChain(flat, [newStage('remesh', flat)]).summaries[0];
    expect(fallback.notes[0]).toMatch(/1% of the bounding-box diagonal/);
    expect(measure(fallback, 'Target edge length')).toBeCloseTo(Math.hypot(1, 0.01) / 100, 12);
  });

  it('leaves a non-manifold mesh unchanged with a reason', () => {
    const fin = grid(2, 1);
    fin.positions.push(0, 0, 1);
    fin.indices.push(0, 4, 9);
    const root = imported(fin),
      run = runStageChain(root, [newStage('remesh', root)], { knitScaleM: 0.1 });
    expect(run.mesh).toBe(root);
    expect(run.summaries[0].notes[0]).toMatch(
      /^Not remeshed: .*non-manifold.*The mesh is unchanged\.$/
    );
  });
});

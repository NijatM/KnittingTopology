import { describe, expect, it } from 'vitest';
import type { ImportedMeshData } from '../../src/core/types';
import { generatePattern } from '../../src/core/generate';
import { parseMeshFile } from '../../src/import/mesh';
import { checkRectangularUV } from '../../src/import/uv-mapping';
import { analyzeMesh } from '../../src/mesh/analysis';
import { chartMesh, type ChartOptions } from '../../src/mesh/chart';
import { grid, sphere, type TestMesh } from './fixtures';

// All meshes here are synthetic analytic constructions; none is measured or downloaded.
const defaults: ChartOptions = {
  piece: 0,
  slit: false,
  openingRadiusM: 0.25,
  endpoints: [],
  corners: [],
  rotate: 0,
};
function asImported(m: TestMesh): ImportedMeshData {
  const text = [
    ...Array.from(
      { length: m.positions.length / 3 },
      (_, v) => `v ${m.positions.slice(v * 3, v * 3 + 3).join(' ')}`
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
  const parsed = parseMeshFile(new TextEncoder().encode(text).buffer as ArrayBuffer, {
    name: 'chart.obj',
    format: 'obj',
    unit: 'm',
  }).mesh;
  return { ...parsed, ...(m.uvs ? { uvs: m.uvs } : {}) };
}
function ready(m: TestMesh) {
  return checkRectangularUV(asImported(m));
}
/** Open tube of `rings` × `segments` quads, radius 1, height 2, outward winding. */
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
/** Torus with major radius 1 and minor radius 0.35, outward winding. */
function torus(u: number, v: number): TestMesh {
  const positions: number[] = [],
    indices: number[] = [];
  for (let i = 0; i < u; i++)
    for (let j = 0; j < v; j++) {
      const a = (2 * Math.PI * i) / u,
        b = (2 * Math.PI * j) / v,
        r = 1 + 0.35 * Math.cos(b);
      positions.push(r * Math.cos(a), r * Math.sin(a), 0.35 * Math.sin(b));
    }
  for (let i = 0; i < u; i++)
    for (let j = 0; j < v; j++) {
      const a = i * v + j,
        b = ((i + 1) % u) * v + j,
        c = ((i + 1) % u) * v + ((j + 1) % v),
        d = i * v + ((j + 1) % v);
      indices.push(a, b, c, a, c, d);
    }
  return { positions, indices };
}

describe('disk cutting and mean-value charts', () => {
  it('reproduces a planar square exactly (linear precision of mean-value weights)', () => {
    const g = grid(12),
      r = chartMesh({ positions: g.positions, indices: g.indices }, defaults);
    expect(r.reason).toBeUndefined();
    expect(r.cutEdges).toBe(0);
    expect(r.splitEdges).toBe(0);
    expect(r.flippedTriangles).toBe(0);
    expect(r.cornerPoints.map((p) => p.slice(0, 2))).toEqual([
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ]);
    const m = r.mesh!;
    for (let v = 0; v < m.positions.length / 3; v++) {
      expect(m.uvs![v * 2]).toBeCloseTo(m.positions[v * 3] + 0.5, 8);
      expect(m.uvs![v * 2 + 1]).toBeCloseTo(m.positions[v * 3 + 1] + 0.5, 8);
    }
    expect(ready(m).status).toBe('ready');
    // Rotating moves UV (0, 0) to the next corner.
    const turned = chartMesh(
      { positions: g.positions, indices: g.indices },
      { ...defaults, rotate: 1 }
    );
    expect(turned.cornerPoints[0].slice(0, 2)).toEqual([0.5, -0.5]);
    expect(ready(turned.mesh!).status).toBe('ready');
  });

  it('cuts an open tube once between its rims', () => {
    const r = chartMesh(tube(8, 24), defaults);
    expect(r.reason).toBeUndefined();
    expect(r.boundariesBefore).toBe(2);
    expect(r.genus).toBe(0);
    expect(r.cutEdges).toBe(8);
    expect(r.cutLengthM).toBeCloseTo(2, 9);
    expect(r.boundaryVertices).toBe(2 * 25 + 2 * 7);
    expect(r.flippedTriangles).toBe(0);
    const report = ready(r.mesh!);
    expect(report.status, report.reason).toBe('ready');
  });

  it('opens a closed sphere with two openings or a slit', () => {
    const s = sphere(16, 32),
      open = chartMesh(s, defaults);
    expect(open.reason).toBeUndefined();
    expect(open.openedTriangles).toBeGreaterThan(0);
    expect(open.endpoints).toHaveLength(2);
    expect(open.flippedTriangles).toBe(0);
    expect(ready(open.mesh!).status).toBe('ready');
    const slit = chartMesh(s, { ...defaults, slit: true });
    expect(slit.reason).toBeUndefined();
    expect(slit.openedTriangles).toBe(0);
    expect(slit.cutEdges).toBeGreaterThan(0);
    expect(slit.flippedTriangles).toBe(0);
    expect(ready(slit.mesh!).status).toBe('ready');
    // Same endpoints and options reproduce the same chart.
    const again = chartMesh(s, { ...defaults, endpoints: open.endpoints });
    expect(again.mesh!.uvs).toEqual(open.mesh!.uvs);
  });

  it('cuts through the handle of a torus', () => {
    const r = chartMesh(torus(32, 12), { ...defaults, openingRadiusM: 0.2 });
    expect(r.reason).toBeUndefined();
    expect(r.genus).toBe(1);
    const s = analyzeMesh(r.mesh!.positions, r.mesh!.indices);
    expect(s.components).toBe(1);
    expect(r.flippedTriangles).toBe(0);
    expect(ready(r.mesh!).status).toBe('ready');
  });

  it('charts the chosen piece and refuses non-manifold input', () => {
    const g = grid(6),
      shifted = g.positions.map((v, i) => (i % 3 === 0 ? v + 3 : v)),
      big = grid(6, 2),
      both: TestMesh = {
        positions: [...big.positions, ...shifted],
        indices: [...big.indices, ...g.indices.map((v) => v + big.positions.length / 3)],
      };
    const largest = chartMesh(both, defaults),
      second = chartMesh(both, { ...defaults, piece: 1 });
    expect(largest.pieces).toBe(2);
    expect(largest.droppedTriangles).toBe(72);
    expect(second.cornerPoints[0][0]).toBeCloseTo(2.5, 9);
    expect(chartMesh(both, { ...defaults, piece: 2 }).reason).toMatch(/does not exist/);
    // A fin on the diagonal 0–8 of the first cell makes a non-manifold edge.
    const fin: TestMesh = {
      positions: [...g.positions, 0, 0, 1],
      indices: [...g.indices, 0, 8, g.positions.length / 3],
    };
    expect(chartMesh(fin, defaults).reason).toMatch(/non-manifold edges/);
    expect(chartMesh(g, { ...defaults, corners: [0, 1, 1, 3] }).reason).toMatch(/Corners/);
  });

  it('a charted closed sphere generates a validated mapped quad network', () => {
    // Opposite chart corners are copies of one cut end; coarse layout quads get UV checks only.
    const r = chartMesh(sphere(16, 32, 0.05), { ...defaults, openingRadiusM: 0.0035 }),
      mesh = asImported(r.mesh!),
      result = generatePattern({
        surface: {
          kind: 'mesh',
          mesh,
          size: 0.1,
          curvature: 0,
          revision: 'chart:test',
          mapping: 'rectangular-obj-uv-v1',
        },
        parameters: {
          strategy: 'patch-grid',
          preset: 'regular',
          family: 'quad',
          spacing: 0.012,
          orientation: 0,
          guideStrength: 0.8,
          relaxation: 0,
          seed: 7,
          patchSides: 4,
          boundaryCounts: [4, 4, 4, 4],
          variant: 0,
        },
        guides: [],
      });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(result.graph.cells.length).toBeGreaterThan(20);
  });
});

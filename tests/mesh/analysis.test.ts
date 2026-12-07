import { describe, expect, it } from 'vitest';
import type { ImportedMeshData } from '../../src/core/types';
import { analyzeImportedMesh } from '../../src/import/mesh';
import { analyzeMesh, buildEdgeTable, nearCoincidentVertices } from '../../src/mesh/analysis';
import { referenceAnalyzeV1 } from './reference-v1-analysis';

/** Deterministic synthetic generator (mulberry32); fixtures are synthetic, not measured. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Centered integer lattice coordinates: ±k on every axis fixes the bounding-box midpoint at 0. */
function centeredPositions(rng: () => number, count: number, k: number): number[] {
  const positions = [-k, -k, -k, k, k, k];
  for (let i = 2; i < count; i++)
    for (let axis = 0; axis < 3; axis++) positions.push(Math.round((rng() * 2 - 1) * k) / 8);
  return positions;
}
function mesh(positions: number[], indices: number[]): ImportedMeshData {
  return {
    positions,
    indices,
    source: {
      name: 'synthetic.obj',
      format: 'obj',
      unit: 'm',
      scaleToMeters: 1,
      centerMeters: [0, 0, 0],
      indexing: 'obj-indices',
      notes: [],
    },
  };
}
/** Random soups with repeated, collapsed, duplicated, reversed and fan-shared triangles. */
function soup(seed: number): ImportedMeshData {
  const rng = random(seed),
    vertices = 4 + Math.floor(rng() * 10),
    positions = centeredPositions(rng, vertices, 1 + Math.floor(rng() * 4)),
    indices: number[] = [],
    triangles = 1 + Math.floor(rng() * 24);
  for (let t = 0; t < triangles; t++) {
    const pick = () => Math.floor(rng() * vertices);
    const r = rng();
    if (r < 0.1 && indices.length) {
      const s = Math.floor(rng() * (indices.length / 3)) * 3;
      indices.push(indices[s + 2], indices[s + 1], indices[s]);
    } else if (r < 0.15) {
      const v = pick();
      indices.push(v, v, pick());
    } else indices.push(pick(), pick(), pick());
  }
  // Ensure at least one nondegenerate triangle through the two extreme corners.
  indices.push(0, 1, 2);
  return mesh(positions, indices);
}
/** Open grid with deleted and flipped triangles. */
function grid(seed: number): ImportedMeshData {
  const rng = random(seed),
    n = 2 + Math.floor(rng() * 6),
    positions: number[] = [],
    indices: number[] = [];
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) positions.push(i - n / 2, j - n / 2, (i + j) % 2 ? 0.5 : -0.5);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i,
        b = a + 1,
        c = a + n + 2,
        d = a + n + 1;
      for (const t of [
        [a, b, c],
        [a, c, d],
      ]) {
        const r = rng();
        if (r < 0.1) continue;
        indices.push(...(r < 0.2 ? [t[2], t[1], t[0]] : t));
      }
    }
  if (!indices.length) indices.push(0, 1, n + 2);
  return mesh(positions, indices);
}

describe('typed-array mesh analysis matches the v1 inspection exactly', () => {
  const cases = [
    ...Array.from({ length: 300 }, (_, i) => ['soup', soup(i + 1)] as const),
    ...Array.from({ length: 100 }, (_, i) => ['grid', grid(i + 1)] as const),
  ];
  it.each(cases.map(([kind, m], i) => [`${kind} ${i}`, m] as const))(
    'statistics and v1 diagnostics agree (%s)',
    (_, input) => {
      const reference = referenceAnalyzeV1(input),
        current = analyzeImportedMesh(input);
      expect(current.statistics).toEqual(reference.statistics);
      const v1 = new Set(reference.diagnostics.map((d) => d.id));
      expect(current.diagnostics.filter((d) => v1.has(d.id))).toEqual(reference.diagnostics);
    }
  );
});

describe('per-element defect lists', () => {
  function bruteEdges(m: ImportedMeshData) {
    const edges = new Map<string, { count: number; orientation: number }>();
    for (let i = 0; i < m.indices.length; i += 3) {
      const t = m.indices.slice(i, i + 3);
      if (new Set(t).size < 3) continue;
      for (let k = 0; k < 3; k++) {
        const v = t[k],
          w = t[(k + 1) % 3],
          key = `${Math.min(v, w)},${Math.max(v, w)}`,
          edge = edges.get(key) ?? { count: 0, orientation: 0 };
        edge.count++;
        edge.orientation += v < w ? 1 : -1;
        edges.set(key, edge);
      }
    }
    const pick = (test: (e: { count: number; orientation: number }) => boolean) =>
      [...edges]
        .filter(([, e]) => test(e))
        .map(([key]) => key)
        .sort();
    return {
      boundary: pick((e) => e.count === 1),
      nonManifold: pick((e) => e.count > 2),
      inconsistent: pick((e) => e.count === 2 && e.orientation !== 0),
    };
  }
  const pairs = (flat: Uint32Array) =>
    Array.from({ length: flat.length / 2 }, (_, i) => `${flat[2 * i]},${flat[2 * i + 1]}`).sort();
  it.each(Array.from({ length: 120 }, (_, i) => (i % 2 ? soup(1000 + i) : grid(1000 + i))))(
    'edge, triangle and vertex lists match brute-force definitions',
    (m) => {
      const { defects, ...stats } = analyzeMesh(m.positions, m.indices),
        brute = bruteEdges(m);
      expect(pairs(defects.boundaryEdges)).toEqual(brute.boundary);
      expect(pairs(defects.nonManifoldEdges)).toEqual(brute.nonManifold);
      expect(pairs(defects.inconsistentEdges)).toEqual(brute.inconsistent);
      expect(defects.nonManifoldVertices.length).toBe(stats.nonManifoldVertices);
      const seen = new Set<string>(),
        duplicates: number[] = [],
        collapsed: number[] = [];
      for (let t = 0; t < m.indices.length / 3; t++) {
        const tri = m.indices.slice(t * 3, t * 3 + 3),
          key = [...tri].sort((a, b) => a - b).join();
        if (seen.has(key)) duplicates.push(t);
        seen.add(key);
        if (new Set(tri).size < 3) collapsed.push(t);
      }
      expect([...defects.duplicateTriangles]).toEqual(duplicates);
      expect([...defects.collapsedTriangles]).toEqual(collapsed);
      const used = new Set(m.indices);
      expect([...defects.isolatedVertices]).toEqual(
        Array.from({ length: m.positions.length / 3 }, (_, v) => v).filter((v) => !used.has(v))
      );
      expect(defects.components).toHaveLength(stats.components);
      expect(defects.components.reduce((s, c) => s + c.vertices, 0)).toBe(stats.usedVertices);
      expect(defects.components.reduce((s, c) => s + c.triangles, 0)).toBe(stats.triangles);
      expect(defects.boundaryCurves.reduce((s, c) => s + c.edges, 0)).toBe(stats.boundaryEdges);
    }
  );
  it('lists the bow-tie vertex and the shared non-manifold edge by declared index', () => {
    const bowTie = analyzeMesh([0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0], [0, 1, 2, 0, 3, 4]);
    expect([...bowTie.defects.nonManifoldVertices]).toEqual([0]);
    expect(bowTie.defects.boundaryCurves).toHaveLength(1);
    const fin = analyzeMesh(
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1],
      [0, 1, 2, 1, 0, 3, 0, 1, 4]
    );
    expect([...fin.defects.nonManifoldEdges]).toEqual([0, 1]);
    expect([...fin.defects.nonManifoldVertices]).toEqual([0, 1]);
  });
  it('measures boundary curves of a square annulus, longest first', () => {
    // Synthetic 4×4 grid of unit squares with the middle 2×2 block removed.
    const positions: number[] = [],
      indices: number[] = [];
    for (let j = 0; j <= 4; j++) for (let i = 0; i <= 4; i++) positions.push(i, j, 0);
    for (let j = 0; j < 4; j++)
      for (let i = 0; i < 4; i++) {
        if (i >= 1 && i <= 2 && j >= 1 && j <= 2) continue;
        const a = j * 5 + i;
        indices.push(a, a + 1, a + 6, a, a + 6, a + 5);
      }
    const { defects } = analyzeMesh(positions, indices);
    expect(defects.boundaryCurves).toEqual([
      { edges: 16, lengthM: 16 },
      { edges: 8, lengthM: 8 },
    ]);
    expect(defects.components).toEqual([{ vertices: 24, triangles: 24, areaM2: 12 }]);
  });
  it('builds sorted undirected edges with ascending half-edge incidence', () => {
    const table = buildEdgeTable([2, 1, 0, 0, 1, 3, 1, 1, 2], 4);
    expect([...table.a]).toEqual([0, 0, 0, 1, 1]);
    expect([...table.b]).toEqual([1, 2, 3, 2, 3]);
    expect([...table.start]).toEqual([0, 2, 3, 4, 5, 6]);
    expect([...table.halfEdges]).toEqual([1, 3, 2, 5, 0, 4]);
    expect([...table.edgeOf]).toEqual([3, 0, 1, 0, 4, 2, -1, -1, -1]);
    expect([...table.orientation]).toEqual([0, 1, -1, -1, 1]);
  });
});

describe('near-coincident detection', () => {
  function brute(positions: number[], tolerance: number) {
    const found: string[] = [];
    for (let i = 0; i < positions.length / 3; i++)
      for (let j = i + 1; j < positions.length / 3; j++) {
        const dx = positions[i * 3] - positions[j * 3],
          dy = positions[i * 3 + 1] - positions[j * 3 + 1],
          dz = positions[i * 3 + 2] - positions[j * 3 + 2];
        if (dx * dx + dy * dy + dz * dz <= tolerance * tolerance) found.push(`${i},${j}`);
      }
    return found.sort();
  }
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('finds exactly the brute-force pairs (seed %i)', (seed) => {
    const rng = random(seed),
      positions: number[] = [];
    for (let i = 0; i < 400; i++) {
      if (i > 0 && rng() < 0.3) {
        const j = Math.floor(rng() * i);
        for (let axis = 0; axis < 3; axis++)
          positions.push(positions[j * 3 + axis] + (rng() - 0.5) * 0.004);
      } else for (let axis = 0; axis < 3; axis++) positions.push(rng());
    }
    const result = nearCoincidentVertices(positions, null, 0.002);
    const expected = brute(positions, 0.002);
    expect(result.truncated).toBe(false);
    expect(result.pairCount).toBe(expected.length);
    expect(
      Array.from({ length: result.pairs.length / 2 }, (_, i) =>
        [result.pairs[2 * i], result.pairs[2 * i + 1]].join()
      ).sort()
    ).toEqual(expected);
    expect(result.vertices).toBe(new Set(expected.flatMap((p) => p.split(','))).size);
  });
  it('excludes unused vertices, caps listing and reports a work bound honestly', () => {
    const positions = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1];
    const all = nearCoincidentVertices(positions, null, 1e-6);
    expect(all).toMatchObject({ pairCount: 3, vertices: 3, truncated: false });
    expect(nearCoincidentVertices(positions, Uint8Array.from([1, 0, 1, 1]), 1e-6).pairCount).toBe(
      1
    );
    expect(nearCoincidentVertices(positions, null, 1e-6, 1).pairs).toHaveLength(2);
    const bounded = nearCoincidentVertices(positions, null, 1e-6, 10, 1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.pairCount).toBeLessThanOrEqual(1);
  });
  it('reports coincident unwelded OBJ seams as a detection diagnostic in millimetre-scale units', () => {
    const report = analyzeImportedMesh(
      mesh([-1, -1, 0, 0, -1, 0, 0, 1, 0, 0, -1, 0, 1, 1, 0, 0, 1, 0], [0, 1, 2, 3, 4, 5])
    );
    expect(report.diagnostics.find((d) => d.id === 'mesh-near-coincident')).toMatchObject({
      value: 2,
      units: 'vertex pairs',
      tolerance: 2e-5,
      toleranceUnits: 'm',
    });
    expect(report.diagnostics.find((d) => d.id === 'mesh-boundary-curves')?.value).toBe(2);
  });
});

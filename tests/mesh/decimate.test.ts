import { describe, expect, it } from 'vitest';
import { analyzeMesh } from '../../src/mesh/analysis';
import {
  buildTriangleBvh,
  closestDistance,
  measuredDeviation,
  pointTriangleDistanceSquared,
} from '../../src/mesh/bvh';
import { decimateMesh } from '../../src/mesh/decimate';
import { grid, random, signedVolume, sphere } from './fixtures';

describe('closest-point queries', () => {
  const tri = [0, 0, 0, 2, 0, 0, 0, 2, 0];
  it.each([
    ['face interior', [0.5, 0.5, 3], 9],
    ['vertex region a', [-1, -1, 0], 2],
    ['vertex region b', [3, -1, 1], 3],
    ['edge region ab', [1, -2, 0], 4],
    ['edge region bc', [2, 2, 0], 2],
    ['on the surface', [0.25, 0.25, 0], 0],
  ])('%s', (_, [x, y, z], expected) => {
    expect(pointTriangleDistanceSquared(x, y, z, tri, 0, 1, 2)).toBeCloseTo(expected, 12);
  });
  it('handles degenerate triangles through their edges', () => {
    expect(pointTriangleDistanceSquared(1, 1, 0, [0, 0, 0, 2, 0, 0, 1, 0, 0], 0, 1, 2)).toBeCloseTo(
      1,
      12
    );
    expect(pointTriangleDistanceSquared(1, 1, 0, [0, 0, 0, 0, 0, 0, 0, 0, 0], 0, 1, 2)).toBeCloseTo(
      2,
      12
    );
  });
  it('agrees with brute force over a random soup', () => {
    const rng = random(7),
      positions = Array.from({ length: 300 * 3 }, () => rng() * 2 - 1),
      indices = Array.from({ length: 200 * 3 }, () => Math.floor(rng() * 300)),
      bvh = buildTriangleBvh(positions, indices);
    for (let q = 0; q < 300; q++) {
      const [x, y, z] = [rng() * 3 - 1.5, rng() * 3 - 1.5, rng() * 3 - 1.5];
      let best = Infinity;
      for (let t = 0; t < 200; t++)
        best = Math.min(
          best,
          pointTriangleDistanceSquared(
            x,
            y,
            z,
            positions,
            indices[t * 3],
            indices[t * 3 + 1],
            indices[t * 3 + 2]
          )
        );
      expect(closestDistance(bvh, x, y, z).distance).toBe(Math.sqrt(best));
    }
  });
});

const closedHealthy = (mesh: { positions: number[]; indices: number[] }) => {
  const a = analyzeMesh(mesh.positions, mesh.indices);
  return {
    boundaryEdges: a.boundaryEdges,
    nonManifoldEdges: a.nonManifoldEdges,
    nonManifoldVertices: a.nonManifoldVertices,
    inconsistentEdges: a.inconsistentEdges,
    collapsedTriangles: a.collapsedTriangles,
    duplicateTriangles: a.duplicateTriangles,
    components: a.components,
    euler: a.euler,
  };
};

describe('quadric error metric reduction', () => {
  it('reduces a closed sphere to the target while keeping it a closed oriented manifold', () => {
    const input = sphere(40, 80), // synthetic; 6,320 triangles
      result = decimateMesh(input, { targetTriangles: 1000 });
    expect(result.indices.length / 3).toBeLessThanOrEqual(1000);
    expect(result.indices.length / 3).toBeGreaterThan(990);
    expect(result.reachedTarget).toBe(true);
    expect(result.placement).toBe('optimal');
    expect(closedHealthy(result)).toEqual({
      boundaryEdges: 0,
      nonManifoldEdges: 0,
      nonManifoldVertices: 0,
      inconsistentEdges: 0,
      collapsedTriangles: 0,
      duplicateTriangles: 0,
      components: 1,
      euler: 2,
    });
    expect(signedVolume(result)).toBeGreaterThan(0.97 * signedVolume(input));
    const deviation = measuredDeviation(
      input.positions,
      null,
      buildTriangleBvh(result.positions, result.indices)
    );
    // Unit sphere: 1,000 triangles have chord sag of the order of 0.01.
    expect(deviation.max).toBeLessThan(0.02);
    expect(deviation.rms).toBeLessThan(deviation.max);
  });
  it('is deterministic', () => {
    const input = sphere(20, 40),
      a = decimateMesh(input, { targetTriangles: 300 }),
      b = decimateMesh(input, { targetTriangles: 300 });
    expect(a).toEqual(b);
  });
  it('keeps every boundary vertex and keeps a flat sheet exactly flat', () => {
    const input = grid(30, 2),
      result = decimateMesh(
        { positions: input.positions, indices: input.indices },
        { targetTriangles: 50 }
      );
    const before = analyzeMesh(input.positions, input.indices),
      after = analyzeMesh(result.positions, result.indices);
    expect(after.boundaryEdges).toBe(before.boundaryEdges);
    expect(result.lockedVertices).toBe(120);
    for (let i = 2; i < result.positions.length; i += 3) expect(result.positions[i]).toBe(0);
    expect(after.areaM2).toBeCloseTo(4, 12);
    expect(after.nonManifoldVertices + after.inconsistentEdges).toBe(0);
    // Only interior vertices can be removed: 31² − 120 = 841.
    expect(result.collapses).toBeLessThanOrEqual(841);
    // Boundary vertices keep their exact positions.
    const boundary = new Set<string>();
    for (let v = 0; v < input.positions.length / 3; v++) {
      const [x, y] = input.positions.slice(v * 3, v * 3 + 2);
      if (Math.abs(Math.abs(x) - 1) < 1e-12 || Math.abs(Math.abs(y) - 1) < 1e-12)
        boundary.add(`${x},${y}`);
    }
    const kept = new Set<string>();
    for (let v = 0; v < result.positions.length / 3; v++)
      kept.add(`${result.positions[v * 3]},${result.positions[v * 3 + 1]}`);
    for (const key of boundary) expect(kept.has(key)).toBe(true);
  });
  it('uses endpoint placement with UVs: positions and UVs stay paired and no UV triangle folds', () => {
    const input = grid(24, 1, (x, y) => 0.2 * Math.sin(3 * x) * Math.cos(2 * y)),
      result = decimateMesh(input, { targetTriangles: 200 });
    expect(result.placement).toBe('endpoint');
    result.sourceVertex.forEach((source, v) => {
      expect(result.positions.slice(v * 3, v * 3 + 3)).toEqual(
        input.positions.slice(source * 3, source * 3 + 3)
      );
      expect(result.uvs!.slice(v * 2, v * 2 + 2)).toEqual(
        input.uvs!.slice(source * 2, source * 2 + 2)
      );
    });
    const uv = result.uvs!;
    for (let t = 0; t < result.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => result.indices[t + k] * 2);
      expect(
        (uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1]) - (uv[b + 1] - uv[a + 1]) * (uv[c] - uv[a])
      ).toBeGreaterThan(0);
    }
  });
  it('locks non-manifold fins and reports an unreachable target honestly', () => {
    const sheet = grid(6),
      tip = sheet.positions.length / 3;
    // A fin sharing the interior edge (8, 16) of the grid: three triangles on one edge.
    const positions = [...sheet.positions, 0, 0, 1],
      indices = [...sheet.indices, 8, 16, tip];
    const result = decimateMesh({ positions, indices }, { targetTriangles: 1 });
    expect(result.reachedTarget).toBe(false);
    const after = analyzeMesh(result.positions, result.indices);
    expect(after.nonManifoldEdges).toBe(1);
    expect(result.indices.length / 3).toBeGreaterThan(1);
  });
  it('drops unused input vertices and records how many', () => {
    const input = grid(4),
      result = decimateMesh(
        { positions: [...input.positions, 5, 5, 5], indices: input.indices },
        { targetTriangles: 1000 }
      );
    expect(result.collapses).toBe(0);
    expect(result.droppedUnusedVertices).toBe(1);
    expect(result.positions).toEqual(input.positions);
  });
  it('cooperates with cancellation', () => {
    expect(() =>
      decimateMesh(sphere(10, 20), { targetTriangles: 10, context: { cancelled: () => true } })
    ).toThrowError(expect.objectContaining({ name: 'AbortError' }));
  });
});

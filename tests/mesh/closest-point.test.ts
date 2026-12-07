import { describe, expect, it } from 'vitest';
import {
  buildTriangleBvh,
  closestDistance,
  closestPoint,
  closestPointOnTriangle,
  pointTriangleDistanceSquared,
} from '../../src/mesh/bvh';

// Deterministic pseudo-random values (synthetic test data).
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}

describe('closest point on a triangle', () => {
  it('matches the exact point–triangle distance and lies on the triangle', () => {
    const r = lcg(7),
      out = new Float64Array(3);
    for (let n = 0; n < 2000; n++) {
      const p = Array.from({ length: 9 }, r),
        q = [r() * 2, r() * 2, r() * 2];
      closestPointOnTriangle(q[0], q[1], q[2], p, 0, 1, 2, out);
      const d2 = (out[0] - q[0]) ** 2 + (out[1] - q[1]) ** 2 + (out[2] - q[2]) ** 2;
      expect(d2).toBeCloseTo(pointTriangleDistanceSquared(q[0], q[1], q[2], p, 0, 1, 2), 12);
      // Barycentric coordinates of the result are within [0, 1] (up to rounding).
      const e1 = [p[3] - p[0], p[4] - p[1], p[5] - p[2]],
        e2 = [p[6] - p[0], p[7] - p[1], p[8] - p[2]],
        w = [out[0] - p[0], out[1] - p[1], out[2] - p[2]],
        dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
        d00 = dot(e1, e1),
        d01 = dot(e1, e2),
        d11 = dot(e2, e2),
        den = d00 * d11 - d01 * d01,
        v = (d11 * dot(w, e1) - d01 * dot(w, e2)) / den,
        u = (d00 * dot(w, e2) - d01 * dot(w, e1)) / den;
      for (const c of [v, u, 1 - v - u]) expect(c).toBeGreaterThan(-1e-9);
    }
  });
  it('handles degenerate triangles through their edges', () => {
    const out = new Float64Array(3),
      line = [0, 0, 0, 2, 0, 0, 1, 0, 0];
    closestPointOnTriangle(1.5, 3, 0, line, 0, 1, 2, out);
    expect([...out]).toEqual([1.5, 0, 0]);
    closestPointOnTriangle(-1, 0, 0, [5, 5, 5, 5, 5, 5, 5, 5, 5], 0, 1, 2, out);
    expect([...out]).toEqual([5, 5, 5]);
  });
  it('the BVH query returns the closest surface point', () => {
    // Two unit squares (synthetic): z = 0 and z = 1.
    const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1],
      indices = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
      bvh = buildTriangleBvh(positions, indices),
      out = new Float64Array(3);
    expect(closestPoint(bvh, 0.3, 0.6, 0.8, out)).toBeGreaterThanOrEqual(2);
    expect(out[0]).toBeCloseTo(0.3, 15);
    expect(out[1]).toBeCloseTo(0.6, 15);
    expect(out[2]).toBe(1);
    expect(closestDistance(bvh, 2, 0.5, 0.2).distance).toBeCloseTo(Math.sqrt(1.04), 15);
    closestPoint(bvh, 2, 0.5, 0.2, out);
    expect([...out].map((x) => +x.toFixed(12))).toEqual([1, 0.5, 0]);
  });
});

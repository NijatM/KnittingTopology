// Synthetic analytic meshes for mesh-core tests. None is measured, scanned or downloaded.

export interface TestMesh {
  positions: number[];
  indices: number[];
  uvs?: number[];
}

/** Deterministic PRNG (mulberry32). */
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Square grid over [−size/2, size/2]², z = height(x, y), counter-clockwise from +z, with UVs. */
export function grid(
  n: number,
  size = 1,
  height: (x: number, y: number) => number = () => 0
): TestMesh {
  const positions: number[] = [],
    indices: number[] = [],
    uvs: number[] = [];
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) {
      const x = (i / n - 0.5) * size,
        y = (j / n - 0.5) * size;
      positions.push(x, y, height(x, y));
      uvs.push(i / n, j / n);
    }
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
    }
  return { positions, indices, uvs };
}

/** Closed latitude–longitude sphere with outward winding and single pole vertices. */
export function sphere(rings: number, segments: number, radius = 1): TestMesh {
  const positions: number[] = [0, 0, radius],
    indices: number[] = [];
  for (let r = 1; r < rings; r++) {
    const theta = (r / rings) * Math.PI;
    for (let s = 0; s < segments; s++) {
      const phi = (s / segments) * 2 * Math.PI;
      positions.push(
        radius * Math.sin(theta) * Math.cos(phi),
        radius * Math.sin(theta) * Math.sin(phi),
        radius * Math.cos(theta)
      );
    }
  }
  positions.push(0, 0, -radius);
  const south = positions.length / 3 - 1,
    at = (r: number, s: number) => 1 + (r - 1) * segments + (s % segments);
  for (let s = 0; s < segments; s++) indices.push(0, at(1, s), at(1, s + 1));
  for (let r = 1; r < rings - 1; r++)
    for (let s = 0; s < segments; s++) {
      const a = at(r, s),
        b = at(r, s + 1),
        c = at(r + 1, s + 1),
        d = at(r + 1, s);
      indices.push(a, d, c, a, c, b);
    }
  for (let s = 0; s < segments; s++) indices.push(south, at(rings - 1, s + 1), at(rings - 1, s));
  return { positions, indices };
}

export function signedVolume(mesh: TestMesh): number {
  const p = mesh.positions;
  let volume = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t + k] * 3);
    volume +=
      (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) +
        p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) +
        p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) /
      6;
  }
  return volume;
}

/** OBJ text (1-based faces) for a synthetic mesh, parsed through the real importer. */
export function objText(mesh: TestMesh): string {
  return [
    ...Array.from(
      { length: mesh.positions.length / 3 },
      (_, v) => `v ${mesh.positions.slice(v * 3, v * 3 + 3).join(' ')}`
    ),
    ...Array.from(
      { length: mesh.indices.length / 3 },
      (_, t) =>
        `f ${mesh.indices
          .slice(t * 3, t * 3 + 3)
          .map((v) => v + 1)
          .join(' ')}`
    ),
  ].join('\n');
}

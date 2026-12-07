import { buildTriangleBvh, type TriangleBvh } from './bvh';

type P = ArrayLike<number>;
const at = (p: P, v: number): [number, number, number] => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];

/** Relative plane-distance tolerance: distances below 1e-12 × local size count as zero. */
const PLANE_EPSILON = 1e-12;

// Scratch storage: the predicate runs millions of times without allocating.
const T = new Float64Array(18),
  DA = new Float64Array(3),
  DB = new Float64Array(3),
  PA = new Float64Array(3),
  PB = new Float64Array(3),
  Q = new Float64Array(12);

/** Signed distances of triangle `from` (offset 0 or 9 in T) to the plane of the other, zeroed. */
function planeDistances(
  from: number,
  plane: number,
  out: Float64Array,
  zero: number,
  normal: Float64Array
): boolean {
  const ux = T[plane + 3] - T[plane],
    uy = T[plane + 4] - T[plane + 1],
    uz = T[plane + 5] - T[plane + 2],
    vx = T[plane + 6] - T[plane],
    vy = T[plane + 7] - T[plane + 1],
    vz = T[plane + 8] - T[plane + 2],
    nx = uy * vz - uz * vy,
    ny = uz * vx - ux * vz,
    nz = ux * vy - uy * vx,
    length = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(length > 0)) return false;
  normal[0] = nx;
  normal[1] = ny;
  normal[2] = nz;
  const offset = nx * T[plane] + ny * T[plane + 1] + nz * T[plane + 2];
  for (let k = 0; k < 3; k++) {
    const d =
      (nx * T[from + k * 3] + ny * T[from + k * 3 + 1] + nz * T[from + k * 3 + 2] - offset) /
      length;
    out[k] = Math.abs(d) <= zero ? 0 : d;
  }
  return true;
}
const NA = new Float64Array(3),
  NB = new Float64Array(3),
  IA = new Float64Array(2),
  IB = new Float64Array(2);
/** Interval of a triangle on the plane-intersection line (Möller 1997); false when coplanar. */
function interval(pr: Float64Array, d: Float64Array, out: Float64Array): boolean {
  let k: number;
  if (d[0] * d[1] > 0) k = 2;
  else if (d[0] * d[2] > 0) k = 1;
  else if (d[1] * d[2] > 0 || d[0] !== 0) k = 0;
  else if (d[1] !== 0) k = 1;
  else if (d[2] !== 0) k = 2;
  else return false;
  const i = (k + 1) % 3,
    j = (k + 2) % 3,
    s = pr[k] + ((pr[i] - pr[k]) * d[k]) / (d[k] - d[i]),
    t = pr[k] + ((pr[j] - pr[k]) * d[k]) / (d[k] - d[j]);
  out[0] = Math.min(s, t);
  out[1] = Math.max(s, t);
  return true;
}
function orient2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}
function onSegment(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  return (
    Math.min(ax, bx) <= cx &&
    cx <= Math.max(ax, bx) &&
    Math.min(ay, by) <= cy &&
    cy <= Math.max(ay, by)
  );
}
function segmentsIntersect2(i: number, j: number, k: number, l: number): boolean {
  const ax = Q[i * 2],
    ay = Q[i * 2 + 1],
    bx = Q[j * 2],
    by = Q[j * 2 + 1],
    cx = Q[k * 2],
    cy = Q[k * 2 + 1],
    dx = Q[l * 2],
    dy = Q[l * 2 + 1];
  const o1 = orient2(ax, ay, bx, by, cx, cy),
    o2 = orient2(ax, ay, bx, by, dx, dy),
    o3 = orient2(cx, cy, dx, dy, ax, ay),
    o4 = orient2(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)))
    return true;
  return (
    (o1 === 0 && onSegment(ax, ay, bx, by, cx, cy)) ||
    (o2 === 0 && onSegment(ax, ay, bx, by, dx, dy)) ||
    (o3 === 0 && onSegment(cx, cy, dx, dy, ax, ay)) ||
    (o4 === 0 && onSegment(cx, cy, dx, dy, bx, by))
  );
}
function inside2(p: number, t0: number): boolean {
  const px = Q[p * 2],
    py = Q[p * 2 + 1];
  const x = orient2(Q[t0 * 2], Q[t0 * 2 + 1], Q[t0 * 2 + 2], Q[t0 * 2 + 3], px, py),
    y = orient2(Q[t0 * 2 + 2], Q[t0 * 2 + 3], Q[t0 * 2 + 4], Q[t0 * 2 + 5], px, py),
    z = orient2(Q[t0 * 2 + 4], Q[t0 * 2 + 5], Q[t0 * 2], Q[t0 * 2 + 1], px, py);
  return (x >= 0 && y >= 0 && z >= 0) || (x <= 0 && y <= 0 && z <= 0);
}
/** Coplanar pair: 2D edge crossings or containment in the projection dropping the largest normal axis. */
function coplanar(normal: Float64Array): boolean {
  const ax = Math.abs(normal[0]),
    ay = Math.abs(normal[1]),
    az = Math.abs(normal[2]),
    drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2,
    u = drop === 0 ? 1 : 0,
    v = drop === 2 ? 1 : 2;
  for (let k = 0; k < 6; k++) {
    Q[k * 2] = T[k * 3 + u];
    Q[k * 2 + 1] = T[k * 3 + v];
  }
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      if (segmentsIntersect2(i, (i + 1) % 3, 3 + j, 3 + ((j + 1) % 3))) return true;
  return inside2(0, 3) || inside2(3, 0);
}
/** Intersection of the two triangles stored in the scratch buffer T. */
function intersectScratch(): boolean {
  let size = 0;
  for (let i = 0; i < 18; i++) size = Math.max(size, Math.abs(T[i]));
  const zero = PLANE_EPSILON * size;
  if (!planeDistances(0, 9, DA, zero, NB)) return false;
  if (DA[0] * DA[1] > 0 && DA[0] * DA[2] > 0) return false;
  if (!planeDistances(9, 0, DB, zero, NA)) return false;
  if (DB[0] * DB[1] > 0 && DB[0] * DB[2] > 0) return false;
  if (DA[0] === 0 && DA[1] === 0 && DA[2] === 0) return coplanar(NA);
  const dx = NA[1] * NB[2] - NA[2] * NB[1],
    dy = NA[2] * NB[0] - NA[0] * NB[2],
    dz = NA[0] * NB[1] - NA[1] * NB[0];
  for (let k = 0; k < 3; k++) {
    PA[k] = dx * T[k * 3] + dy * T[k * 3 + 1] + dz * T[k * 3 + 2];
    PB[k] = dx * T[9 + k * 3] + dy * T[9 + k * 3 + 1] + dz * T[9 + k * 3 + 2];
  }
  if (!interval(PA, DA, IA) || !interval(PB, DB, IB)) return coplanar(NA);
  return Math.max(IA[0], IB[0]) <= Math.min(IA[1], IB[1]);
}

/**
 * Closed-set triangle–triangle intersection (Möller 1997 interval test; coplanar pairs by 2D
 * edge and containment tests). Plane distances use a relative zero tolerance; this is a
 * floating-point predicate, not an exact one. Degenerate (zero-normal) triangles return false.
 */
export function trianglesIntersect(a: number[][], b: number[][]): boolean {
  for (let k = 0; k < 3; k++)
    for (let axis = 0; axis < 3; axis++) {
      T[k * 3 + axis] = a[k][axis];
      T[9 + k * 3 + axis] = b[k][axis];
    }
  return intersectScratch();
}
/** Same predicate on indexed triangles of two position buffers. */
export function indexedTrianglesIntersect(
  pa: P,
  ia: ArrayLike<number>,
  t: number,
  pb: P,
  ib: ArrayLike<number>,
  u: number
): boolean {
  for (let k = 0; k < 3; k++) {
    const va = ia[t * 3 + k] * 3,
      vb = ib[u * 3 + k] * 3;
    for (let axis = 0; axis < 3; axis++) {
      T[k * 3 + axis] = pa[va + axis];
      T[9 + k * 3 + axis] = pb[vb + axis];
    }
  }
  return intersectScratch();
}

export interface SelfIntersections {
  /** Intersecting triangle pairs found (a lower bound when `truncated`). */
  pairCount: number;
  /** Listed pairs [t, u] with t < u, at most the listing cap. */
  pairs: Uint32Array;
  /** Sorted triangles that appear in a listed pair. */
  triangles: Uint32Array;
  truncated: boolean;
}

const MAX_LISTED_INTERSECTIONS = 50_000;
const MAX_INTERSECTION_TESTS = 20_000_000;

/** Same vertex index, or two vertices at exactly the same position (unwelded duplicates). */
function sameVertex(positions: P, a: number, b: number): boolean {
  return (
    a === b ||
    (positions[a * 3] === positions[b * 3] &&
      positions[a * 3 + 1] === positions[b * 3 + 1] &&
      positions[a * 3 + 2] === positions[b * 3 + 2])
  );
}
function sharesVertex(positions: P, indices: ArrayLike<number>, t: number, u: number): boolean {
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      if (sameVertex(positions, indices[t * 3 + i], indices[u * 3 + j])) return true;
  return false;
}
/** Per-triangle bounds (min xyz, max xyz) and a flag for collapsed or zero-normal triangles. */
function triangleBoxes(
  positions: P,
  indices: ArrayLike<number>
): { box: Float64Array; skip: Uint8Array } {
  const triangles = indices.length / 3,
    box = new Float64Array(triangles * 6),
    skip = new Uint8Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const a = indices[t * 3] * 3,
      b = indices[t * 3 + 1] * 3,
      c = indices[t * 3 + 2] * 3;
    for (let axis = 0; axis < 3; axis++) {
      box[t * 6 + axis] = Math.min(positions[a + axis], positions[b + axis], positions[c + axis]);
      box[t * 6 + 3 + axis] = Math.max(
        positions[a + axis],
        positions[b + axis],
        positions[c + axis]
      );
    }
    if (a === b || b === c || a === c) {
      skip[t] = 1;
      continue;
    }
    const ux = positions[b] - positions[a],
      uy = positions[b + 1] - positions[a + 1],
      uz = positions[b + 2] - positions[a + 2],
      vx = positions[c] - positions[a],
      vy = positions[c + 1] - positions[a + 1],
      vz = positions[c + 2] - positions[a + 2],
      nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    if (!(nx * nx + ny * ny + nz * nz > 0)) skip[t] = 1;
  }
  return { box, skip };
}
function overlap(b: Float64Array, x: number, y: number): boolean {
  return (
    b[x * 6] <= b[y * 6 + 3] &&
    b[y * 6] <= b[x * 6 + 3] &&
    b[x * 6 + 1] <= b[y * 6 + 4] &&
    b[y * 6 + 1] <= b[x * 6 + 4] &&
    b[x * 6 + 2] <= b[y * 6 + 5] &&
    b[y * 6 + 2] <= b[x * 6 + 5]
  );
}
function leaf(bvh: TriangleBvh, node: number): Uint32Array {
  const start = -bvh.left[node] - 1;
  return bvh.order.subarray(start, start + bvh.count[node]);
}

/**
 * Intersecting pairs of non-collapsed triangles that share no vertex, found by a
 * self-traversal of the triangle BVH. A shared vertex is the same index or an identical
 * position (unwelded duplicates). Pairs sharing a vertex are not tested, so folds across a
 * shared vertex or edge are not reported. Work is bounded; counts are lower bounds when
 * `truncated`. Detection only.
 */
export function selfIntersections(
  positions: P,
  indices: ArrayLike<number>,
  options: {
    bvh?: TriangleBvh;
    maxListed?: number;
    maxTests?: number;
    /** Only report pairs with at least one triangle for which this returns true. */
    include?: (t: number) => boolean;
  } = {}
): SelfIntersections {
  const triangles = indices.length / 3,
    maxListed = options.maxListed ?? MAX_LISTED_INTERSECTIONS,
    maxTests = options.maxTests ?? MAX_INTERSECTION_TESTS,
    none = {
      pairCount: 0,
      pairs: new Uint32Array(),
      triangles: new Uint32Array(),
      truncated: false,
    };
  if (triangles < 2) return none;
  const bvh = options.bvh ?? buildTriangleBvh(positions, indices);
  const { box, skip } = triangleBoxes(positions, indices);
  const listed: number[] = [],
    stack: number[] = [0, 0];
  let pairCount = 0,
    tests = 0,
    truncated = false;
  const test = (t: number, u: number) => {
    if (
      t === u ||
      skip[t] ||
      skip[u] ||
      !overlap(box, t, u) ||
      sharesVertex(positions, indices, t, u)
    )
      return;
    if (options.include && !options.include(t) && !options.include(u)) return;
    if (++tests > maxTests) {
      truncated = true;
      return;
    }
    if (!indexedTrianglesIntersect(positions, indices, t, positions, indices, u)) return;
    pairCount++;
    if (listed.length < maxListed * 2) listed.push(Math.min(t, u), Math.max(t, u));
  };
  while (stack.length && !truncated) {
    const y = stack.pop()!,
      x = stack.pop()!;
    if (!overlap(bvh.bounds, x, y)) continue;
    const xLeaf = bvh.left[x] < 0,
      yLeaf = bvh.left[y] < 0;
    if (xLeaf && yLeaf) {
      const tx = leaf(bvh, x),
        ty = leaf(bvh, y);
      for (let i = 0; i < tx.length; i++)
        for (let j = x === y ? i + 1 : 0; j < ty.length; j++) test(tx[i], ty[j]);
    } else if (x === y) {
      const l = bvh.left[x],
        r = bvh.right[x];
      stack.push(l, l, r, r, l, r);
    } else if (xLeaf || (!yLeaf && y < x)) {
      stack.push(x, bvh.left[y], x, bvh.right[y]);
    } else {
      stack.push(bvh.left[x], y, bvh.right[x], y);
    }
  }
  // Canonical listing order: by (t, u).
  const order = Array.from({ length: listed.length / 2 }, (_, i) => i).sort(
    (i, j) => listed[i * 2] - listed[j * 2] || listed[i * 2 + 1] - listed[j * 2 + 1]
  );
  const pairs = new Uint32Array(listed.length);
  order.forEach((i, k) => {
    pairs[k * 2] = listed[i * 2];
    pairs[k * 2 + 1] = listed[i * 2 + 1];
  });
  const marked = new Uint8Array(triangles);
  for (const t of pairs) marked[t] = 1;
  const list: number[] = [];
  for (let t = 0; t < triangles; t++) if (marked[t]) list.push(t);
  return { pairCount, pairs, triangles: Uint32Array.from(list), truncated };
}

/**
 * Whether the triangle with the given corner indices (into `positions`) intersects any BVH
 * triangle that is not excluded and shares no vertex (index or identical position) with it.
 * `positions` and the BVH must use the same vertex numbering.
 */
export function triangleHitsAny(
  bvh: TriangleBvh,
  positions: P,
  corners: readonly number[],
  excluded: (t: number) => boolean
): boolean {
  const query = corners.map((v) => at(positions, v)),
    lo = [0, 1, 2].map((axis) => Math.min(...query.map((q) => q[axis]))),
    hi = [0, 1, 2].map((axis) => Math.max(...query.map((q) => q[axis]))),
    b = bvh.bounds,
    stack = [0];
  while (stack.length) {
    const node = stack.pop()!;
    if (
      b[node * 6] > hi[0] ||
      b[node * 6 + 3] < lo[0] ||
      b[node * 6 + 1] > hi[1] ||
      b[node * 6 + 4] < lo[1] ||
      b[node * 6 + 2] > hi[2] ||
      b[node * 6 + 5] < lo[2]
    )
      continue;
    if (bvh.left[node] >= 0) {
      stack.push(bvh.left[node], bvh.right[node]);
      continue;
    }
    for (const u of leaf(bvh, node)) {
      if (excluded(u)) continue;
      const a = bvh.indices[u * 3],
        b = bvh.indices[u * 3 + 1],
        c = bvh.indices[u * 3 + 2];
      if (
        a === b ||
        b === c ||
        a === c ||
        corners.some(
          (v) =>
            sameVertex(positions, v, a) ||
            sameVertex(positions, v, b) ||
            sameVertex(positions, v, c)
        )
      )
        continue;
      for (let k = 0; k < 3; k++)
        for (let axis = 0; axis < 3; axis++) {
          T[k * 3 + axis] = query[k][axis];
          T[9 + k * 3 + axis] = bvh.positions[bvh.indices[u * 3 + k] * 3 + axis];
        }
      if (intersectScratch()) return true;
    }
  }
  return false;
}

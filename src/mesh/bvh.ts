/**
 * Bounding-volume hierarchy over triangles (median split on the longest centroid axis, leaves of
 * up to four triangles) with exact closest-point queries. Used for measured one-sided deviation.
 */
export interface TriangleBvh {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Per node: min xyz, max xyz. */
  bounds: Float64Array;
  /** Interior: child node indices; leaf: left = −(first + 1) into `order`. */
  left: Int32Array;
  right: Int32Array;
  /** Leaf triangle range [start, start + count) into `order`. */
  count: Uint8Array;
  order: Uint32Array;
}

const LEAF_SIZE = 4;

export function buildTriangleBvh(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>
): TriangleBvh {
  const triangles = indices.length / 3,
    centroid = new Float64Array(triangles * 3),
    box = new Float64Array(triangles * 6),
    order = new Uint32Array(triangles);
  for (let t = 0; t < triangles; t++) {
    order[t] = t;
    for (let axis = 0; axis < 3; axis++) {
      const a = positions[indices[t * 3] * 3 + axis],
        b = positions[indices[t * 3 + 1] * 3 + axis],
        c = positions[indices[t * 3 + 2] * 3 + axis];
      centroid[t * 3 + axis] = (a + b + c) / 3;
      box[t * 6 + axis] = Math.min(a, b, c);
      box[t * 6 + 3 + axis] = Math.max(a, b, c);
    }
  }
  const capacity = Math.max(1, 2 * triangles),
    bounds = new Float64Array(capacity * 6),
    left = new Int32Array(capacity),
    right = new Int32Array(capacity),
    count = new Uint8Array(capacity);
  let nodes = 0;
  const stack: [number, number, number][] = [];
  const allocate = (start: number, end: number): number => {
    const node = nodes++;
    stack.push([node, start, end]);
    return node;
  };
  allocate(0, triangles);
  while (stack.length) {
    const [node, start, end] = stack.pop()!;
    const b = bounds.subarray(node * 6, node * 6 + 6);
    b.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    const cmin = [Infinity, Infinity, Infinity],
      cmax = [-Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      const t = order[i];
      for (let axis = 0; axis < 3; axis++) {
        b[axis] = Math.min(b[axis], box[t * 6 + axis]);
        b[3 + axis] = Math.max(b[3 + axis], box[t * 6 + 3 + axis]);
        cmin[axis] = Math.min(cmin[axis], centroid[t * 3 + axis]);
        cmax[axis] = Math.max(cmax[axis], centroid[t * 3 + axis]);
      }
    }
    if (end - start <= LEAF_SIZE) {
      left[node] = -(start + 1);
      count[node] = end - start;
      continue;
    }
    const axis = [0, 1, 2].reduce((best, a) =>
      cmax[a] - cmin[a] > cmax[best] - cmin[best] ? a : best
    );
    const mid = (start + end) >> 1;
    // Deterministic median by centroid, tie-broken by triangle index.
    const slice = Array.from(order.subarray(start, end)).sort(
      (x, y) => centroid[x * 3 + axis] - centroid[y * 3 + axis] || x - y
    );
    order.set(slice, start);
    left[node] = allocate(start, mid);
    right[node] = allocate(mid, end);
  }
  return {
    positions,
    indices,
    bounds: bounds.slice(0, nodes * 6),
    left: left.slice(0, nodes),
    right: right.slice(0, nodes),
    count: count.slice(0, nodes),
    order,
  };
}

/** Squared distance from p to the closest point of triangle abc (Ericson 2005, §5.1.5). */
export function pointTriangleDistanceSquared(
  px: number,
  py: number,
  pz: number,
  p: ArrayLike<number>,
  ia: number,
  ib: number,
  ic: number
): number {
  const ax = p[ia * 3],
    ay = p[ia * 3 + 1],
    az = p[ia * 3 + 2];
  const abx = p[ib * 3] - ax,
    aby = p[ib * 3 + 1] - ay,
    abz = p[ib * 3 + 2] - az;
  const acx = p[ic * 3] - ax,
    acy = p[ic * 3 + 1] - ay,
    acz = p[ic * 3 + 2] - az;
  const cx = aby * acz - abz * acy,
    cy = abz * acx - abx * acz,
    cz = abx * acy - aby * acx;
  if (!(cx * cx + cy * cy + cz * cz > 0))
    // Degenerate triangle: the closest point lies on one of its edges.
    return Math.min(
      segmentDistanceSquared(px, py, pz, p, ia, ib),
      segmentDistanceSquared(px, py, pz, p, ib, ic),
      segmentDistanceSquared(px, py, pz, p, ic, ia)
    );
  const apx = px - ax,
    apy = py - ay,
    apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz,
    d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) {
    qx = ax;
    qy = ay;
    qz = az;
  } else {
    const bpx = px - p[ib * 3],
      bpy = py - p[ib * 3 + 1],
      bpz = pz - p[ib * 3 + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz,
      d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - p[ic * 3],
      cpy = py - p[ic * 3 + 1],
      cpz = pz - p[ic * 3 + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz,
      d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2,
      vb = d5 * d2 - d1 * d6,
      va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) {
      qx = ax + abx;
      qy = ay + aby;
      qz = az + abz;
    } else if (d6 >= 0 && d5 <= d6) {
      qx = ax + acx;
      qy = ay + acy;
      qz = az + acz;
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      qx = ax + v * abx;
      qy = ay + v * aby;
      qz = az + v * abz;
    } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const w = d2 / (d2 - d6);
      qx = ax + w * acx;
      qy = ay + w * acy;
      qz = az + w * acz;
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      qx = p[ib * 3] + w * (p[ic * 3] - p[ib * 3]);
      qy = p[ib * 3 + 1] + w * (p[ic * 3 + 1] - p[ib * 3 + 1]);
      qz = p[ib * 3 + 2] + w * (p[ic * 3 + 2] - p[ib * 3 + 2]);
    } else {
      const denominator = va + vb + vc;
      const v = vb / denominator,
        w = vc / denominator;
      qx = ax + abx * v + acx * w;
      qy = ay + aby * v + acy * w;
      qz = az + abz * v + acz * w;
    }
  }
  return (px - qx) ** 2 + (py - qy) ** 2 + (pz - qz) ** 2;
}
function segmentDistanceSquared(
  px: number,
  py: number,
  pz: number,
  p: ArrayLike<number>,
  ia: number,
  ib: number
): number {
  const ax = p[ia * 3],
    ay = p[ia * 3 + 1],
    az = p[ia * 3 + 2],
    dx = p[ib * 3] - ax,
    dy = p[ib * 3 + 1] - ay,
    dz = p[ib * 3 + 2] - az,
    length = dx * dx + dy * dy + dz * dz,
    t =
      length > 0
        ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / length))
        : 0;
  return (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2 + (pz - az - t * dz) ** 2;
}
function boxDistanceSquared(
  b: Float64Array,
  node: number,
  x: number,
  y: number,
  z: number
): number {
  const o = node * 6,
    dx = Math.max(b[o] - x, 0, x - b[o + 3]),
    dy = Math.max(b[o + 1] - y, 0, y - b[o + 4]),
    dz = Math.max(b[o + 2] - z, 0, z - b[o + 5]);
  return dx * dx + dy * dy + dz * dz;
}

/** Exact Euclidean distance from a point to the closest triangle (lowest index on ties). */
export function closestDistance(
  bvh: TriangleBvh,
  x: number,
  y: number,
  z: number,
  stack: Int32Array = new Int32Array(128)
): { distance: number; triangle: number } {
  let best = Infinity,
    triangle = -1,
    top = 0;
  if (!bvh.left.length) return { distance: Infinity, triangle };
  stack[top++] = 0;
  const { bounds, left, right, count, order, indices, positions } = bvh;
  while (top) {
    const node = stack[--top];
    if (boxDistanceSquared(bounds, node, x, y, z) >= best) continue;
    if (left[node] < 0) {
      const start = -left[node] - 1;
      for (let i = start; i < start + count[node]; i++) {
        const t = order[i],
          d = pointTriangleDistanceSquared(
            x,
            y,
            z,
            positions,
            indices[t * 3],
            indices[t * 3 + 1],
            indices[t * 3 + 2]
          );
        if (d < best || (d === best && t < triangle)) {
          best = d;
          triangle = t;
        }
      }
      continue;
    }
    const l = left[node],
      r = right[node],
      dl = boxDistanceSquared(bounds, l, x, y, z),
      dr = boxDistanceSquared(bounds, r, x, y, z);
    if (top + 2 > stack.length) {
      const grown = new Int32Array(stack.length * 2);
      grown.set(stack);
      stack = grown;
    }
    // Visit the nearer child first.
    if (dl <= dr) {
      stack[top++] = r;
      stack[top++] = l;
    } else {
      stack[top++] = l;
      stack[top++] = r;
    }
  }
  return { distance: Math.sqrt(best), triangle };
}

/**
 * One-sided deviation: distance from every listed source vertex to the closest point of the
 * target surface. Reports the maximum and the root mean square, in the coordinate units.
 */
export function measuredDeviation(
  sourcePositions: ArrayLike<number>,
  sourceVertices: ArrayLike<number> | null,
  target: TriangleBvh,
  checkpoint?: (fraction: number) => void
): { max: number; rms: number; samples: number } {
  const stack = new Int32Array(128),
    samples = sourceVertices ? sourceVertices.length : sourcePositions.length / 3;
  let max = 0,
    sum = 0;
  for (let i = 0; i < samples; i++) {
    if (checkpoint && i % 4096 === 0) checkpoint(i / samples);
    const v = sourceVertices ? sourceVertices[i] : i,
      { distance } = closestDistance(
        target,
        sourcePositions[v * 3],
        sourcePositions[v * 3 + 1],
        sourcePositions[v * 3 + 2],
        stack
      );
    max = Math.max(max, distance);
    sum += distance * distance;
  }
  return { max, rms: samples ? Math.sqrt(sum / samples) : 0, samples };
}

/**
 * Closest point of triangle abc to p (Ericson 2005, §5.1.5), written to `out`. Degenerate
 * triangles use the closest of their three edges.
 */
export function closestPointOnTriangle(
  px: number,
  py: number,
  pz: number,
  p: ArrayLike<number>,
  ia: number,
  ib: number,
  ic: number,
  out: Float64Array
): void {
  const a = [p[ia * 3], p[ia * 3 + 1], p[ia * 3 + 2]],
    b = [p[ib * 3], p[ib * 3 + 1], p[ib * 3 + 2]],
    c = [p[ic * 3], p[ic * 3 + 1], p[ic * 3 + 2]];
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
    ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
    n = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
  const set = (x: number[], y: number[], t: number) => {
    for (let k = 0; k < 3; k++) out[k] = x[k] + t * (y[k] - x[k]);
  };
  if (!(n[0] * n[0] + n[1] * n[1] + n[2] * n[2] > 0)) {
    let best = Infinity;
    const tmp = new Float64Array(3);
    for (const [x, y] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const d = [y[0] - x[0], y[1] - x[1], y[2] - x[2]],
        dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2],
        t =
          dd > 0
            ? Math.max(
                0,
                Math.min(1, ((px - x[0]) * d[0] + (py - x[1]) * d[1] + (pz - x[2]) * d[2]) / dd)
              )
            : 0;
      for (let k = 0; k < 3; k++) tmp[k] = x[k] + t * d[k];
      const e = (tmp[0] - px) ** 2 + (tmp[1] - py) ** 2 + (tmp[2] - pz) ** 2;
      if (e < best) {
        best = e;
        out.set(tmp);
      }
    }
    return;
  }
  const ap = [px - a[0], py - a[1], pz - a[2]],
    dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const d1 = dot(ab, ap),
    d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return set(a, a, 0);
  const bp = [px - b[0], py - b[1], pz - b[2]],
    d3 = dot(ab, bp),
    d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return set(b, b, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return set(a, b, d1 / (d1 - d3));
  const cp = [px - c[0], py - c[1], pz - c[2]],
    d5 = dot(ab, cp),
    d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return set(c, c, 0);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return set(a, c, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return set(b, c, (d4 - d3) / (d4 - d3 + (d5 - d6)));
  const denom = 1 / (va + vb + vc),
    v = vb * denom,
    w = vc * denom;
  for (let k = 0; k < 3; k++) out[k] = a[k] + ab[k] * v + ac[k] * w;
}

/** Closest surface point to (x, y, z), written to `out`; returns the triangle (−1 if empty). */
export function closestPoint(
  bvh: TriangleBvh,
  x: number,
  y: number,
  z: number,
  out: Float64Array,
  stack?: Int32Array
): number {
  const { triangle } = closestDistance(bvh, x, y, z, stack);
  if (triangle < 0) return -1;
  closestPointOnTriangle(
    x,
    y,
    z,
    bvh.positions,
    bvh.indices[triangle * 3],
    bvh.indices[triangle * 3 + 1],
    bvh.indices[triangle * 3 + 2],
    out
  );
  return triangle;
}

/**
 * Hole filling after Liepa (2003), "Filling holes in meshes", Eurographics Symposium on
 * Geometry Processing: (1) a minimum-weight triangulation of the boundary loop by dynamic
 * programming, minimizing the largest dihedral angle and then total area; (2) refinement to the
 * density of the surrounding mesh with circumsphere edge relaxation; (3) fairing of the new
 * vertices by minimizing uniform umbrella-operator energy with the loop and its outer ring fixed.
 */
type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (u: V3, v: V3): V3 => [
  u[1] * v[2] - u[2] * v[1],
  u[2] * v[0] - u[0] * v[2],
  u[0] * v[1] - u[1] * v[0],
];
const dot = (u: V3, v: V3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const norm = (u: V3) => Math.hypot(u[0], u[1], u[2]);

/** Largest boundary loop handled by the cubic dynamic program. */
export const MAX_FILL_LOOP = 400;
const ANGLE_EPSILON = 1e-9;

export interface HoleLoop {
  /** Vertex indices in the direction of the existing boundary half-edges. */
  vertices: number[];
  /**
   * For loop edge i (vertices[i] → vertices[i + 1]): the third vertex of the existing triangle on
   * that edge, or −1. Used for the dihedral term at the rim.
   */
  outer: number[];
}
export interface FillOptions {
  refine?: boolean;
  fair?: boolean;
  /** Outer one-ring of each loop vertex in the existing mesh (for density and fairing). */
  neighbors?: (v: number) => readonly number[];
  maxNewVertices?: number;
}
export interface FillResult {
  /** New positions appended after the input positions (xyz, meters). */
  positions: number[];
  /** New triangles, oriented consistently with the surrounding mesh. */
  triangles: number[];
  newVertices: number;
}

/**
 * Fill one boundary loop. New triangles use the reverse direction of the loop's existing
 * half-edges, so the patch continues the surrounding winding. Returns null when the loop is
 * longer than MAX_FILL_LOOP or has fewer than three vertices.
 */
export function fillHole(
  positions: ArrayLike<number>,
  loop: HoleLoop,
  options: FillOptions = {}
): FillResult | null {
  const n = loop.vertices.length;
  if (n < 3 || n > MAX_FILL_LOOP) return null;
  const point = (v: number): V3 => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
  // Work on the reversed loop so that triangles (i, m, k) with i < m < k follow the new winding.
  const ring = [...loop.vertices].reverse(),
    // Reversed loop edge (ring[i], ring[i+1]) is original edge n - 2 - i (mod n).
    rimThird = (i: number) => loop.outer[(((n - 2 - i) % n) + n) % n],
    p = ring.map(point);
  const normal = (a: V3, b: V3, c: V3): V3 => {
    const v = cross(sub(b, a), sub(c, a)),
      l = norm(v);
    return l > 0 ? scale(v, 1 / l) : [0, 0, 0];
  };
  const angle = (n1: V3, n2: V3) => Math.acos(Math.max(-1, Math.min(1, dot(n1, n2))));
  // Outer triangle normal of the existing mesh on rim edge (ring[i], ring[i+1]).
  const rimNormal = (i: number): V3 | null => {
    const third = rimThird(i);
    if (third < 0) return null;
    // The existing triangle runs ring[i+1] → ring[i] → third.
    return normal(p[(i + 1) % n], p[i], point(third));
  };
  // DP over sub-polygons ring[i..k]: weight (maximum dihedral angle, area).
  const size = n * n,
    worstAngle = new Float64Array(size),
    area = new Float64Array(size),
    choice = new Int32Array(size).fill(-1);
  const idx = (i: number, k: number) => i * n + k;
  const triNormal = (i: number, m: number, k: number) => normal(p[i], p[m], p[k]);
  // Normal of the triangle chosen across edge (i, k) inside sub-polygon i..k, if any.
  const innerNormal = (i: number, k: number): V3 | null => {
    if (k === i + 1) return null;
    const m = choice[idx(i, k)];
    return m < 0 ? null : triNormal(i, m, k);
  };
  for (let gap = 2; gap < n; gap++)
    for (let i = 0; i + gap < n; i++) {
      const k = i + gap;
      let bestAngle = Infinity,
        bestArea = Infinity,
        best = -1;
      for (let m = i + 1; m < k; m++) {
        const t = triNormal(i, m, k),
          triArea = norm(cross(sub(p[m], p[i]), sub(p[k], p[i]))) / 2;
        let worst = Math.max(
          m > i + 1 ? worstAngle[idx(i, m)] : 0,
          k > m + 1 ? worstAngle[idx(m, k)] : 0
        );
        const neighborsAcross = [
          m === i + 1 ? rimNormal(i) : innerNormal(i, m),
          k === m + 1 ? rimNormal(m) : innerNormal(m, k),
          // The closing edge (0, n-1) borders the rim edge (ring[n-1], ring[0]).
          i === 0 && k === n - 1 ? rimNormal(n - 1) : null,
        ];
        for (const other of neighborsAcross) if (other) worst = Math.max(worst, angle(t, other));
        const total =
          triArea + (m > i + 1 ? area[idx(i, m)] : 0) + (k > m + 1 ? area[idx(m, k)] : 0);
        if (
          worst < bestAngle - ANGLE_EPSILON ||
          (Math.abs(worst - bestAngle) <= ANGLE_EPSILON && total < bestArea)
        ) {
          bestAngle = worst;
          bestArea = total;
          best = m;
        }
      }
      worstAngle[idx(i, k)] = bestAngle;
      area[idx(i, k)] = bestArea;
      choice[idx(i, k)] = best;
    }
  // Collect triangles as local ring indices.
  const local: number[] = [],
    pending: [number, number][] = [[0, n - 1]];
  while (pending.length) {
    const [i, k] = pending.pop()!;
    if (k - i < 2) continue;
    const m = choice[idx(i, k)];
    local.push(i, m, k);
    pending.push([i, m], [m, k]);
  }
  // Local vertex store: ring vertices first, then new ones.
  const pts: V3[] = p.map((v) => [...v] as V3),
    tris = local;
  if (options.refine !== false) refine(pts, tris, n, ring, positions, options);
  if (options.fair !== false && pts.length > n) fair(pts, tris, n, ring, positions, options);
  const base = positions.length / 3,
    globalOf = (l: number) => (l < n ? ring[l] : base + l - n);
  return {
    positions: pts.slice(n).flat(),
    triangles: tris.map(globalOf),
    newVertices: pts.length - n,
  };
}

/** Average length of existing edges at each rim vertex (Liepa's scale attribute σ). */
function rimScale(
  ring: number[],
  pts: V3[],
  positions: ArrayLike<number>,
  options: FillOptions
): number[] {
  const n = ring.length;
  return ring.map((v, i) => {
    const neighbors = options.neighbors?.(v) ?? [];
    const lengths = neighbors.map((w) =>
      norm(sub(pts[i], [positions[w * 3], positions[w * 3 + 1], positions[w * 3 + 2]]))
    );
    if (!lengths.length)
      lengths.push(norm(sub(pts[i], pts[(i + 1) % n])), norm(sub(pts[i], pts[(i + n - 1) % n])));
    return lengths.reduce((s, l) => s + l, 0) / lengths.length;
  });
}

const ALPHA = Math.SQRT2;
/** Liepa §3.2: centroid splits where the triangle is coarser than the rim density, plus relaxation. */
function refine(
  pts: V3[],
  tris: number[],
  n: number,
  ring: number[],
  positions: ArrayLike<number>,
  options: FillOptions
): void {
  const sigma = rimScale(ring, pts, positions, options),
    maxNew = options.maxNewVertices ?? 20_000;
  for (let pass = 0; pass < 64; pass++) {
    let split = false;
    const count = tris.length / 3;
    for (let t = 0; t < count; t++) {
      if (pts.length - n >= maxNew) break;
      const [a, b, c] = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
      const centroid = scale(add(add(pts[a], pts[b]), pts[c]), 1 / 3),
        sc = (sigma[a] + sigma[b] + sigma[c]) / 3;
      if (
        [a, b, c].every((m) => {
          const d = ALPHA * norm(sub(centroid, pts[m]));
          return d > sc && d > sigma[m];
        })
      ) {
        const v = pts.length;
        pts.push(centroid);
        sigma.push(sc);
        tris[t * 3 + 2] = v;
        tris.push(b, c, v, c, a, v);
        split = true;
      }
    }
    relax(pts, tris, n);
    if (!split) break;
  }
}
/** Swap interior edges whose opposite vertex lies inside the other triangle's circumsphere. */
function relax(pts: V3[], tris: number[], n: number): void {
  for (let pass = 0; pass < 32; pass++) {
    const owner = new Map<string, number[]>();
    for (let h = 0; h < tris.length; h++) {
      const a = tris[h],
        b = tris[h - (h % 3) + ((h + 1) % 3)],
        key = a < b ? `${a},${b}` : `${b},${a}`;
      const list = owner.get(key);
      if (list) list.push(h);
      else owner.set(key, [h]);
    }
    let swapped = false;
    const touched = new Uint8Array(tris.length / 3);
    for (const [key, list] of owner) {
      if (list.length !== 2) continue;
      const [h1, h2] = list,
        t1 = (h1 / 3) | 0,
        t2 = (h2 / 3) | 0;
      if (touched[t1] || touched[t2]) continue;
      const [a, b] = key.split(',').map(Number);
      // Rim edges are fixed: both endpoints on the loop and adjacent in it.
      if (a < n && b < n && (Math.abs(a - b) === 1 || Math.abs(a - b) === n - 1)) continue;
      const c = tris[t1 * 3 + (((h1 % 3) + 2) % 3)],
        d = tris[t2 * 3 + (((h2 % 3) + 2) % 3)];
      if (c === d) continue;
      if (!insideCircumsphere(pts[a], pts[b], pts[c], pts[d])) continue;
      // New edge (c, d) must not already exist.
      if (owner.has(c < d ? `${c},${d}` : `${d},${c}`)) continue;
      const from = tris[h1],
        to = tris[t1 * 3 + (((h1 % 3) + 1) % 3)];
      // Triangle 1 is (from, to, c); triangle 2 is (to, from, d).
      tris.splice(t1 * 3, 3, from, d, c);
      tris.splice(t2 * 3, 3, to, c, d);
      touched[t1] = touched[t2] = 1;
      swapped = true;
    }
    if (!swapped) break;
  }
}
/** Whether d lies strictly inside the smallest sphere through a, b, c (the circumcircle's sphere). */
function insideCircumsphere(a: V3, b: V3, c: V3, d: V3): boolean {
  const ab = sub(b, a),
    ac = sub(c, a),
    n = cross(ab, ac),
    nn = dot(n, n);
  if (!(nn > 0)) return false;
  const center = add(
      a,
      scale(add(scale(cross(n, ab), dot(ac, ac)), scale(cross(ac, n), dot(ab, ab))), 1 / (2 * nn))
    ),
    r = norm(sub(a, center));
  return norm(sub(d, center)) < r * (1 - 1e-12);
}

/**
 * Liepa §3.3 fairing: interior vertices minimize Σ |U(v)|² over interior and rim vertices with
 * the uniform umbrella U(v) = mean(neighbours) − v; rim vertices and their outer one-ring stay
 * fixed. Solved per coordinate by conjugate gradients on the normal equations (CGLS).
 */
function fair(
  pts: V3[],
  tris: number[],
  n: number,
  ring: number[],
  positions: ArrayLike<number>,
  options: FillOptions
): void {
  const total = pts.length,
    adjacency: Set<number>[] = Array.from({ length: total }, () => new Set<number>());
  for (let t = 0; t < tris.length; t += 3)
    for (let k = 0; k < 3; k++) {
      adjacency[tris[t + k]].add(tris[t + ((k + 1) % 3)]);
      adjacency[tris[t + k]].add(tris[t + ((k + 2) % 3)]);
    }
  // Outer neighbours of rim vertices are fixed points outside the patch.
  const outer: V3[][] = ring.map((v) =>
    (options.neighbors?.(v) ?? []).map(
      (w) => [positions[w * 3], positions[w * 3 + 1], positions[w * 3 + 2]] as V3
    )
  );
  const unknowns = total - n,
    rows: { vertex: number; inner: number[]; fixed: V3; count: number }[] = [];
  for (let v = 0; v < total; v++) {
    const inner = [...adjacency[v]],
      fixedOuter = v < n ? outer[v] : [];
    const count = inner.length + fixedOuter.length;
    if (!count) continue;
    rows.push({
      vertex: v,
      inner,
      fixed: fixedOuter.reduce((s, q) => add(s, q), [0, 0, 0]),
      count,
    });
  }
  // Row r: U(v) = (Σ inner + Σ fixed)/count − v, linear in unknown positions (index v − n).
  const apply = (x: Float64Array, out: Float64Array, axis: number, withConstant: boolean) => {
    rows.forEach((row, r) => {
      let s = withConstant ? row.fixed[axis] / row.count : 0;
      for (const w of row.inner)
        s += (w >= n ? x[w - n] : withConstant ? pts[w][axis] : 0) / row.count;
      s -= row.vertex >= n ? x[row.vertex - n] : withConstant ? pts[row.vertex][axis] : 0;
      out[r] = s;
    });
  };
  const applyTranspose = (y: Float64Array, out: Float64Array) => {
    out.fill(0);
    rows.forEach((row, r) => {
      for (const w of row.inner) if (w >= n) out[w - n] += y[r] / row.count;
      if (row.vertex >= n) out[row.vertex - n] -= y[r];
    });
  };
  const m = rows.length,
    iterations = Math.min(4 * unknowns + 50, 4000);
  for (let axis = 0; axis < 3; axis++) {
    const x = new Float64Array(unknowns);
    for (let i = 0; i < unknowns; i++) x[i] = pts[n + i][axis];
    // Residual r = −A x − b with the constant (fixed) part included.
    const r = new Float64Array(m);
    apply(x, r, axis, true);
    for (let i = 0; i < m; i++) r[i] = -r[i];
    const s = new Float64Array(unknowns);
    applyTranspose(r, s);
    const p = s.slice(),
      q = new Float64Array(m);
    let gamma = s.reduce((acc, v) => acc + v * v, 0);
    const stop = gamma * 1e-24;
    for (let it = 0; it < iterations && gamma > stop; it++) {
      apply(p, q, axis, false);
      const qq = q.reduce((acc, v) => acc + v * v, 0);
      if (!(qq > 0)) break;
      const alpha = gamma / qq;
      for (let i = 0; i < unknowns; i++) x[i] += alpha * p[i];
      for (let i = 0; i < m; i++) r[i] -= alpha * q[i];
      applyTranspose(r, s);
      const next = s.reduce((acc, v) => acc + v * v, 0),
        beta = next / gamma;
      gamma = next;
      for (let i = 0; i < unknowns; i++) p[i] = s[i] + beta * p[i];
    }
    for (let i = 0; i < unknowns; i++) pts[n + i][axis] = x[i];
  }
}

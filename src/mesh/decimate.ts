import type { GenerationContext } from '../core/types';
import { buildEdgeTable, edgeCount, isCollapsed, nonManifoldVertexList } from './analysis';

/** Method identifier recorded with every reduction. */
export const DECIMATION_METHOD = 'qem-garland-heckbert-1997/v1';

export interface DecimationInput {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Per-vertex UVs; when present, collapses keep an endpoint position and its UV. */
  uvs?: ArrayLike<number>;
}
export interface DecimationResult {
  positions: number[];
  indices: number[];
  uvs?: number[];
  /** Input vertex index of each output vertex. */
  sourceVertex: Uint32Array;
  collapses: number;
  /** Vertices never moved or removed: boundary, non-manifold, inconsistent or collapsed elements. */
  lockedVertices: number;
  /** Input vertices without any triangle after reduction (including unused input vertices). */
  droppedUnusedVertices: number;
  reachedTarget: boolean;
  placement: 'optimal' | 'endpoint';
}

/** Indexed binary min-heap over vertices; ties are broken by the smaller vertex index. */
class VertexHeap {
  private readonly heap: Int32Array;
  private readonly position: Int32Array;
  readonly key: Float64Array;
  private size = 0;
  constructor(n: number) {
    this.heap = new Int32Array(n);
    this.position = new Int32Array(n).fill(-1);
    this.key = new Float64Array(n);
  }
  private less(a: number, b: number): boolean {
    const ka = this.key[a],
      kb = this.key[b];
    return ka < kb || (ka === kb && a < b);
  }
  private swap(i: number, j: number): void {
    const a = this.heap[i],
      b = this.heap[j];
    this.heap[i] = b;
    this.heap[j] = a;
    this.position[b] = i;
    this.position[a] = j;
  }
  private up(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(this.heap[i], this.heap[parent])) return;
      this.swap(i, parent);
      i = parent;
    }
  }
  private down(i: number): void {
    for (;;) {
      const l = i * 2 + 1,
        r = l + 1;
      let m = i;
      if (l < this.size && this.less(this.heap[l], this.heap[m])) m = l;
      if (r < this.size && this.less(this.heap[r], this.heap[m])) m = r;
      if (m === i) return;
      this.swap(i, m);
      i = m;
    }
  }
  set(v: number, key: number): void {
    if (!Number.isFinite(key)) return this.remove(v);
    this.key[v] = key;
    let i = this.position[v];
    if (i < 0) {
      i = this.size++;
      this.heap[i] = v;
      this.position[v] = i;
    }
    this.up(i);
    this.down(this.position[v]);
  }
  remove(v: number): void {
    const i = this.position[v];
    if (i < 0) return;
    const last = --this.size;
    if (i !== last) {
      this.swap(i, last);
      this.position[v] = -1;
      this.up(i);
      this.down(i);
    } else this.position[v] = -1;
  }
  pop(): number {
    if (!this.size) return -1;
    const v = this.heap[0];
    this.remove(v);
    return v;
  }
}

function quadricError(q: Float64Array, o: number, x: number, y: number, z: number): number {
  return Math.max(
    0,
    q[o] * x * x +
      2 * q[o + 1] * x * y +
      2 * q[o + 2] * x * z +
      2 * q[o + 3] * x +
      q[o + 4] * y * y +
      2 * q[o + 5] * y * z +
      2 * q[o + 6] * y +
      q[o + 7] * z * z +
      2 * q[o + 8] * z +
      q[o + 9]
  );
}

/**
 * Garland–Heckbert (1997) quadric error metric simplification by greedy edge collapse.
 * Area-weighted plane quadrics; optimal placement (3 × 3 solve, falling back to the best of
 * endpoints and midpoint) or endpoint placement when UVs must stay single-valued. A collapse is
 * accepted only when the link condition holds, no triangle normal reverses or vanishes, no UV
 * triangle folds, and valences stay at least three. Boundary, non-manifold and inconsistently
 * oriented elements are locked. Deterministic: ties are broken by vertex index.
 */
export function decimateMesh(
  input: DecimationInput,
  options: { targetTriangles: number; context?: GenerationContext }
): DecimationResult {
  const n = input.positions.length / 3,
    triangles = input.indices.length / 3,
    pos = Float64Array.from(input.positions),
    tri = Int32Array.from(input.indices),
    uv = input.uvs,
    endpoint = !!uv,
    alive = new Uint8Array(triangles).fill(1),
    removed = new Uint8Array(n),
    context = options.context;
  let aliveCount = triangles;
  // Corner lists: each vertex links the corners (3t + k) that reference it.
  const head = new Int32Array(n).fill(-1),
    next = new Int32Array(triangles * 3);
  for (let c = triangles * 3 - 1; c >= 0; c--) {
    next[c] = head[tri[c]];
    head[tri[c]] = c;
  }
  const locked = new Uint8Array(n),
    table = buildEdgeTable(tri, n);
  for (let e = 0; e < table.a.length; e++)
    if (edgeCount(table, e) !== 2 || table.orientation[e] !== 0)
      locked[table.a[e]] = locked[table.b[e]] = 1;
  for (const v of nonManifoldVertexList(tri, n, table)) locked[v] = 1;
  for (let t = 0; t < triangles; t++)
    if (isCollapsed(tri, t))
      locked[tri[t * 3]] = locked[tri[t * 3 + 1]] = locked[tri[t * 3 + 2]] = 1;
  const quadric = new Float64Array(n * 10);
  for (let t = 0; t < triangles; t++) {
    const a = tri[t * 3] * 3,
      b = tri[t * 3 + 1] * 3,
      c = tri[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a],
      uy = pos[b + 1] - pos[a + 1],
      uz = pos[b + 2] - pos[a + 2],
      vx = pos[c] - pos[a],
      vy = pos[c + 1] - pos[a + 1],
      vz = pos[c + 2] - pos[a + 2];
    let nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0)) continue;
    const area = length / 2;
    nx /= length;
    ny /= length;
    nz /= length;
    const d = -(nx * pos[a] + ny * pos[a + 1] + nz * pos[a + 2]),
      plane = [nx * nx, nx * ny, nx * nz, nx * d, ny * ny, ny * nz, ny * d, nz * nz, nz * d, d * d];
    for (const v of [tri[t * 3], tri[t * 3 + 1], tri[t * 3 + 2]])
      for (let k = 0; k < 10; k++) quadric[v * 10 + k] += area * plane[k];
  }

  const ring: number[] = [],
    trianglesU: number[] = [],
    trianglesX: number[] = [],
    stamp = new Int32Array(n);
  let epoch = 0;
  function trianglesOf(v: number, out: number[]): number[] {
    out.length = 0;
    let previous = -1;
    for (let c = head[v]; c >= 0;) {
      const following = next[c],
        t = (c / 3) | 0;
      if (!alive[t] || tri[c] !== v) {
        if (previous < 0) head[v] = following;
        else next[previous] = following;
      } else {
        out.push(t);
        previous = c;
      }
      c = following;
    }
    return out;
  }
  function neighbors(v: number, out: number[]): number[] {
    epoch++;
    out.length = 0;
    const list = trianglesOf(v, []);
    for (const t of list)
      for (let k = 0; k < 3; k++) {
        const w = tri[t * 3 + k];
        if (w !== v && stamp[w] !== epoch) {
          stamp[w] = epoch;
          out.push(w);
        }
      }
    return out;
  }
  const placement = new Float64Array(n * 3),
    target = new Int32Array(n).fill(-1),
    sum = new Float64Array(10);
  function place(u: number, x: number, out: Float64Array, o: number): number {
    for (let k = 0; k < 10; k++) sum[k] = quadric[u * 10 + k] + quadric[x * 10 + k];
    const candidates: number[][] = [];
    if (endpoint || locked[x]) candidates.push([pos[x * 3], pos[x * 3 + 1], pos[x * 3 + 2]]);
    else {
      const [a, b, c, , d, e, , f] = sum,
        det = a * (d * f - e * e) - b * (b * f - c * e) + c * (b * e - c * d),
        scale = ((a + d + f) / 3) ** 3;
      if (Math.abs(det) > 1e-9 * scale && scale > 0) {
        const r0 = -sum[3],
          r1 = -sum[6],
          r2 = -sum[8];
        const px = (r0 * (d * f - e * e) - b * (r1 * f - e * r2) + c * (r1 * e - d * r2)) / det,
          py = (a * (r1 * f - e * r2) - r0 * (b * f - c * e) + c * (b * r2 - r1 * c)) / det,
          pz = (a * (d * r2 - r1 * e) - b * (b * r2 - r1 * c) + r0 * (b * e - c * d)) / det;
        const mx = (pos[u * 3] + pos[x * 3]) / 2,
          my = (pos[u * 3 + 1] + pos[x * 3 + 1]) / 2,
          mz = (pos[u * 3 + 2] + pos[x * 3 + 2]) / 2,
          edge = Math.hypot(
            pos[u * 3] - pos[x * 3],
            pos[u * 3 + 1] - pos[x * 3 + 1],
            pos[u * 3 + 2] - pos[x * 3 + 2]
          );
        if (Math.hypot(px - mx, py - my, pz - mz) <= edge) candidates.push([px, py, pz]);
      }
      if (!candidates.length)
        for (const w of [0, 0.5, 1])
          candidates.push([0, 1, 2].map((i) => pos[u * 3 + i] * (1 - w) + pos[x * 3 + i] * w));
    }
    let best = Infinity;
    for (const p of candidates) {
      const error = quadricError(sum, 0, p[0], p[1], p[2]);
      if (error < best) {
        best = error;
        out[o] = p[0];
        out[o + 1] = p[1];
        out[o + 2] = p[2];
      }
    }
    return best;
  }
  const valence = (v: number) => neighbors(v, []).length;
  function normalOf(
    t: number,
    moved: number,
    other: number,
    p: ArrayLike<number> | null,
    o: number
  ) {
    const v = [0, 1, 2].map((k) => tri[t * 3 + k]);
    const at = (w: number, i: number) =>
      p && (w === moved || w === other) ? p[o + i] : pos[w * 3 + i];
    const ux = at(v[1], 0) - at(v[0], 0),
      uy = at(v[1], 1) - at(v[0], 1),
      uz = at(v[1], 2) - at(v[0], 2),
      wx = at(v[2], 0) - at(v[0], 0),
      wy = at(v[2], 1) - at(v[0], 1),
      wz = at(v[2], 2) - at(v[0], 2);
    return [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
  }
  function uvArea(t: number, from: number, to: number): number {
    const v = [0, 1, 2].map((k) => (tri[t * 3 + k] === from ? to : tri[t * 3 + k]));
    const u = uv!;
    return (
      (u[v[1] * 2] - u[v[0] * 2]) * (u[v[2] * 2 + 1] - u[v[0] * 2 + 1]) -
      (u[v[1] * 2 + 1] - u[v[0] * 2 + 1]) * (u[v[2] * 2] - u[v[0] * 2])
    );
  }
  /** Collapse u into x at placement p: topology, geometry and UV validity. */
  function valid(u: number, x: number, p: Float64Array, o: number): boolean {
    if (locked[u] || removed[u] || removed[x]) return false;
    trianglesOf(u, trianglesU);
    trianglesOf(x, trianglesX);
    const opposite: number[] = [];
    for (const t of trianglesU) {
      let hasX = false,
        other = -1;
      for (let k = 0; k < 3; k++) {
        const w = tri[t * 3 + k];
        if (w === x) hasX = true;
        else if (w !== u) other = w;
      }
      if (hasX) opposite.push(other);
    }
    if (opposite.length !== 2 || opposite[0] === opposite[1]) return false;
    const neighborsU = neighbors(u, []);
    neighbors(x, ring);
    epoch++;
    for (const w of neighborsU) stamp[w] = epoch;
    let common = 0;
    for (const w of ring) if (stamp[w] === epoch) common++;
    if (common !== 2) return false;
    if (neighborsU.length + ring.length - 4 < 3) return false;
    for (const w of opposite) if (valence(w) - 1 < (locked[w] ? 2 : 3)) return false;
    const moving = endpoint || locked[x] ? [trianglesU] : [trianglesU, trianglesX];
    for (const list of moving)
      for (const t of list) {
        let shared = 0;
        for (let k = 0; k < 3; k++) if (tri[t * 3 + k] === u || tri[t * 3 + k] === x) shared++;
        if (shared === 2) continue;
        const before = normalOf(t, u, x, null, 0),
          after = normalOf(t, u, x, p, o),
          dot = before[0] * after[0] + before[1] * after[1] + before[2] * after[2],
          length = Math.hypot(...after);
        if (!(dot > 0) || !(length > 1e-12 * Math.hypot(...before))) return false;
        if (uv && list === trianglesU) {
          const area = uvArea(t, u, x),
            original = uvArea(t, u, u);
          if (!(area * original > 0)) return false;
        }
      }
    return true;
  }
  const heap = new VertexHeap(n),
    order: number[] = [];
  function evaluate(u: number): void {
    target[u] = -1;
    if (locked[u] || removed[u]) return heap.remove(u);
    const candidates = neighbors(u, []).sort((a, b) => a - b),
      costs = candidates.map((x) => place(u, x, placement, u * 3));
    order.length = 0;
    for (let i = 0; i < candidates.length; i++) order.push(i);
    order.sort((i, j) => costs[i] - costs[j] || candidates[i] - candidates[j]);
    for (const i of order) {
      const x = candidates[i];
      place(u, x, placement, u * 3);
      if (valid(u, x, placement, u * 3)) {
        target[u] = x;
        return heap.set(u, costs[i]);
      }
    }
    heap.remove(u);
  }
  for (let v = 0; v < n; v++) {
    if (v % 4096 === 0) checkpointing(0);
    evaluate(v);
  }
  function checkpointing(fraction: number): void {
    if (context?.cancelled?.()) {
      const error = new Error('Mesh reduction cancelled');
      error.name = 'AbortError';
      throw error;
    }
    context?.progress?.(fraction, 'Reducing triangles');
  }
  const goal = Math.max(1, Math.floor(options.targetTriangles));
  let collapses = 0;
  while (aliveCount > goal) {
    const u = heap.pop();
    if (u < 0) break;
    const x = target[u];
    if (x < 0 || !valid(u, x, placement, u * 3)) {
      evaluate(u);
      continue;
    }
    for (const t of trianglesOf(u, trianglesU)) {
      let hasX = false;
      for (let k = 0; k < 3; k++) if (tri[t * 3 + k] === x) hasX = true;
      if (hasX) {
        alive[t] = 0;
        aliveCount--;
      } else for (let k = 0; k < 3; k++) if (tri[t * 3 + k] === u) tri[t * 3 + k] = x;
    }
    // Splice u's corner list in front of x's list.
    let last = head[u];
    if (last >= 0) {
      while (next[last] >= 0) last = next[last];
      next[last] = head[x];
      head[x] = head[u];
    }
    head[u] = -1;
    removed[u] = 1;
    for (let i = 0; i < 3; i++) pos[x * 3 + i] = placement[u * 3 + i];
    for (let k = 0; k < 10; k++) quadric[x * 10 + k] += quadric[u * 10 + k];
    collapses++;
    if (collapses % 2048 === 0)
      checkpointing((triangles - aliveCount) / Math.max(1, triangles - goal));
    evaluate(x);
    for (const w of neighbors(x, [])) evaluate(w);
  }
  const map = new Int32Array(n).fill(-1),
    indices: number[] = [];
  for (let t = 0; t < triangles; t++)
    if (alive[t]) for (let k = 0; k < 3; k++) map[tri[t * 3 + k]] = 0;
  const sourceVertex: number[] = [],
    positions: number[] = [],
    uvs: number[] = [];
  for (let v = 0; v < n; v++) {
    if (map[v] < 0) continue;
    map[v] = sourceVertex.length;
    sourceVertex.push(v);
    positions.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    if (uv) uvs.push(uv[v * 2], uv[v * 2 + 1]);
  }
  for (let t = 0; t < triangles; t++)
    if (alive[t]) for (let k = 0; k < 3; k++) indices.push(map[tri[t * 3 + k]]);
  let lockedVertices = 0;
  for (let v = 0; v < n; v++) lockedVertices += locked[v];
  return {
    positions,
    indices,
    ...(uv ? { uvs } : {}),
    sourceVertex: Uint32Array.from(sourceVertex),
    collapses,
    lockedVertices,
    droppedUnusedVertices: n - collapses - sourceVertex.length,
    reachedTarget: aliveCount <= goal,
    placement: endpoint ? 'endpoint' : 'optimal',
  };
}

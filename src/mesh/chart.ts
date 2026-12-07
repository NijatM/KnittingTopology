import type { GenerationContext } from '../core/types';
import { buildEdgeTable, edgeCount, isCollapsed, type EdgeTable } from './analysis';
import { buildCsr, DisjointSets, type Csr } from './sort';
import {
  boundaryLoops,
  manifoldTwins,
  splitFans,
  triangleComponents,
  type TriMesh,
} from './topology';

/**
 * Disk cutting and rectangular charting of one mesh piece.
 *
 * 1. One vertex-connected piece is kept (largest area first); it must be edge-manifold, vertex-
 *    manifold and consistently oriented.
 * 2. A closed piece is opened: two openings (triangles within a geodesic radius of two far vertices)
 *    or a single slit (shortest edge path between them).
 * 3. Cut graph: distances from the root boundary (or slit end) by Dijkstra; the dual graph's
 *    maximum spanning tree under σ(e) = d(a) + d(b) + |e| (after Erickson and Whittlesey 2005)
 *    leaves the uncrossed edges, which are pruned of dangling paths. Cutting along them, plus the
 *    slit, gives a topological disk.
 * 4. Four boundary corners (largest turning angle π − Σ incident angles, local maxima) or the user's
 *    positions; interior edges joining two vertices of one rectangle side are split at the midpoint.
 * 5. Floater (2003) mean-value convex-combination map onto the unit square, boundary by arc length,
 *    solved per coordinate with Jacobi-preconditioned BiCGSTAB.
 * Convex-combination maps with positive weights onto a convex boundary are bijective in exact
 * arithmetic (Tutte 1963; Floater 1997, 2003); floating-point results are checked and flipped
 * triangles are counted.
 */
export const CHART_METHOD = 'disk-cut-floater-mvc/v1';
/** Relative residual target and iteration bound of each coordinate solve. */
export const SOLVER_TOLERANCE = 1e-11;
const MAX_SOLVER_ITERATIONS = 10_000;

type V3 = [number, number, number];
export interface ChartOptions {
  /** 0 = largest piece by area. */
  piece: number;
  slit: boolean;
  openingRadiusM: number;
  /** Two input vertex ids (opening centres or slit ends), or empty for the farthest pair. */
  endpoints: readonly number[];
  /** Four strictly increasing positions along the disk boundary loop, or empty for automatic. */
  corners: readonly number[];
  /** Which of the four corners maps to UV (0, 0). */
  rotate: number;
  context?: GenerationContext;
}
export interface ChartResult {
  /** Null when charting is impossible (`reason`); the input is then left unchanged. */
  mesh: TriMesh | null;
  reason?: string;
  pieces: number;
  droppedTriangles: number;
  genus: number;
  boundariesBefore: number;
  openedTriangles: number;
  /** Input vertex ids used as opening centres or slit ends (empty when not needed). */
  endpoints: number[];
  /** Input-frame positions of `endpoints`. */
  endpointPoints: V3[];
  cutEdges: number;
  cutLengthM: number;
  splitEdges: number;
  boundaryVertices: number;
  /** Sorted corner positions along the disk boundary loop. */
  corners: number[];
  autoCorners: boolean;
  /** Corner points for UV (0,0), (1,0), (1,1), (0,1), input frame. */
  cornerPoints: V3[];
  flippedTriangles: number;
  solverIterations: number;
  solverResidual: number;
}

const point = (p: ArrayLike<number>, v: number): V3 => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
function distance(p: ArrayLike<number>, a: number, b: number): number {
  return Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
}
function cancelled(context?: GenerationContext): void {
  if (context?.cancelled?.()) {
    const error = new Error('Charting cancelled.');
    error.name = 'AbortError';
    throw error;
  }
}

/** Binary min-heap of (key, id) with lazy deletion. */
class MinHeap {
  private keys: number[] = [];
  private ids: number[] = [];
  get size() {
    return this.ids.length;
  }
  push(id: number, key: number) {
    const { keys, ids } = this;
    let i = ids.length;
    keys.push(key);
    ids.push(id);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] < key || (keys[parent] === key && ids[parent] <= id)) break;
      keys[i] = keys[parent];
      ids[i] = ids[parent];
      i = parent;
    }
    keys[i] = key;
    ids[i] = id;
  }
  pop(): number {
    const { keys, ids } = this,
      top = ids[0],
      lastKey = keys.pop()!,
      lastId = ids.pop()!;
    if (ids.length) {
      let i = 0;
      for (;;) {
        let child = i * 2 + 1;
        if (child >= ids.length) break;
        if (
          child + 1 < ids.length &&
          (keys[child + 1] < keys[child] ||
            (keys[child + 1] === keys[child] && ids[child + 1] < ids[child]))
        )
          child++;
        if (keys[child] > lastKey || (keys[child] === lastKey && ids[child] >= lastId)) break;
        keys[i] = keys[child];
        ids[i] = ids[child];
        i = child;
      }
      keys[i] = lastKey;
      ids[i] = lastId;
    }
    return top;
  }
}

interface Graph {
  n: number;
  table: EdgeTable;
  /** Vertex → incident edge ids. */
  adjacency: Csr;
  length: Float64Array;
}
function graphOf(positions: ArrayLike<number>, indices: ArrayLike<number>): Graph {
  const n = positions.length / 3,
    table = buildEdgeTable(indices, n),
    edges = table.a.length,
    adjacency = buildCsr(n, edges * 2, (emit) => {
      for (let e = 0; e < edges; e++) {
        emit(table.a[e], e);
        emit(table.b[e], e);
      }
    }),
    length = new Float64Array(edges);
  for (let e = 0; e < edges; e++) length[e] = distance(positions, table.a[e], table.b[e]);
  return { n, table, adjacency, length };
}
const other = (g: Graph, e: number, v: number) =>
  g.table.a[e] === v ? g.table.b[e] : g.table.a[e];
/** Multi-source Dijkstra along edges; `parent` holds the tree edge towards the sources (−1 at sources). */
function dijkstra(g: Graph, sources: readonly number[], limit = Infinity) {
  const d = new Float64Array(g.n).fill(Infinity),
    parent = new Int32Array(g.n).fill(-1),
    done = new Uint8Array(g.n),
    heap = new MinHeap();
  for (const s of sources) {
    d[s] = 0;
    heap.push(s, 0);
  }
  while (heap.size) {
    const v = heap.pop();
    if (done[v]) continue;
    done[v] = 1;
    for (let s = g.adjacency.start[v]; s < g.adjacency.start[v + 1]; s++) {
      const e = g.adjacency.items[s],
        w = other(g, e, v),
        next = d[v] + g.length[e];
      if (next < d[w] && next <= limit) {
        d[w] = next;
        parent[w] = e;
        heap.push(w, next);
      }
    }
  }
  return { d, parent };
}
function farthest(d: Float64Array): number {
  let best = 0;
  for (let v = 1; v < d.length; v++) if (d[v] !== Infinity && d[v] > d[best]) best = v;
  return best;
}

/** Keep the listed triangles and renumber used vertices in ascending order. */
function subMesh(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  keep: (t: number) => boolean
) {
  const n = positions.length / 3,
    map = new Int32Array(n).fill(-1),
    kept: number[] = [];
  for (let t = 0; t < indices.length / 3; t++)
    if (keep(t)) for (let k = 0; k < 3; k++) kept.push(indices[t * 3 + k]);
  for (const v of kept) map[v] = 0;
  const out: number[] = [];
  let next = 0;
  for (let v = 0; v < n; v++)
    if (map[v] === 0) {
      map[v] = next++;
      out.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    }
  return { positions: out, indices: kept.map((v) => map[v]), map };
}
function triangleArea(p: ArrayLike<number>, a: number, b: number, c: number): number {
  const u = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]),
    w = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]);
  return (
    Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2
  );
}
/** Reason the mesh cannot be cut and charted as is, or null. */
/** Why a mesh is not a consistently oriented manifold, naming the repair to add, or null. */
export function manifoldProblem(mesh: TriMesh, noun = 'piece'): string | null {
  const n = mesh.positions.length / 3;
  for (let t = 0; t < mesh.indices.length / 3; t++)
    if (isCollapsed(mesh.indices, t))
      return `The ${noun} has collapsed triangles; add the degenerate-triangle repair first.`;
  const table = buildEdgeTable(mesh.indices, n);
  for (let e = 0; e < table.a.length; e++) {
    const c = edgeCount(table, e);
    if (c > 2) return `The ${noun} has non-manifold edges; add the non-manifold repair first.`;
    if (c === 2 && table.orientation[e] !== 0)
      return `The ${noun} is not consistently oriented; add the orientation repair first.`;
  }
  if (splitFans(mesh, manifoldTwins(mesh.indices, table)).added)
    return `The ${noun} has non-manifold vertices; add the non-manifold repair first.`;
  return null;
}
function topology(mesh: TriMesh) {
  const n = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, n),
    loops = boundaryLoops(mesh.indices, n, table),
    chi = n - table.a.length + mesh.indices.length / 3;
  return { loops, chi, genus: (2 - chi - loops.length) / 2 };
}
/** Interior angle sums at each vertex. */
function angleSums(p: ArrayLike<number>, indices: ArrayLike<number>): Float64Array {
  const sums = new Float64Array(p.length / 3);
  for (let t = 0; t < indices.length / 3; t++)
    for (let k = 0; k < 3; k++) {
      const a = indices[t * 3 + k],
        b = indices[t * 3 + ((k + 1) % 3)],
        c = indices[t * 3 + ((k + 2) % 3)];
      sums[a] += cornerAngle(p, a, b, c);
    }
  return sums;
}
function cornerAngle(p: ArrayLike<number>, a: number, b: number, c: number): number {
  const u = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]),
    w = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]),
    cross = Math.hypot(
      u[1] * w[2] - u[2] * w[1],
      u[2] * w[0] - u[0] * w[2],
      u[0] * w[1] - u[1] * w[0]
    ),
    dot = u[0] * w[0] + u[1] * w[1] + u[2] * w[2];
  return Math.atan2(cross, dot);
}

/**
 * Two boundary loops joined by one cut path (two openings, or an open tube): the four corners are
 * the two copies of each cut end on the disk boundary (D29), so the opening rims and the two cut
 * sides become the rectangle sides. Null when the cut is not a single path between two loops.
 */
function cutEndCorners(
  mesh: TriMesh,
  table: EdgeTable,
  inCut: Uint8Array,
  topo: { loops: { vertices: number[] }[]; genus: number },
  slitEnd: number,
  positions: ArrayLike<number>,
  loop: number[]
): number[] | null {
  if (slitEnd >= 0 || topo.loops.length !== 2 || topo.genus !== 0) return null;
  const onLoop = new Uint8Array(mesh.positions.length / 3);
  for (const l of topo.loops) for (const v of l.vertices) onLoop[v] = 1;
  const ends = new Set<number>();
  for (let e = 0; e < table.a.length; e++)
    if (inCut[e] && edgeCount(table, e) === 2)
      for (const v of [table.a[e], table.b[e]]) if (onLoop[v]) ends.add(v);
  if (ends.size !== 2) return null;
  const at = [...ends].map((v) => point(mesh.positions, v)),
    found: number[] = [];
  loop.forEach((v, i) => {
    const q = point(positions, v);
    if (at.some((p) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2])) found.push(i);
  });
  return found.length === 4 ? found : null;
}

/** Four corners: local maxima of turning angle, largest first, else equal arc-length spacing. */
function autoCorners(p: ArrayLike<number>, indices: ArrayLike<number>, loop: number[]): number[] {
  const L = loop.length,
    sums = angleSums(p, indices),
    turning = loop.map((v) => Math.PI - sums[v]),
    window = Math.max(1, Math.round(L / 64)),
    candidates: number[] = [];
  for (let i = 0; i < L; i++) {
    let peak = true;
    for (let k = 1; k <= window && peak; k++)
      if (turning[(i + k) % L] > turning[i] || turning[(i - k + L) % L] >= turning[i]) peak = false;
    if (peak) candidates.push(i);
  }
  candidates.sort((x, y) => turning[y] - turning[x] || x - y);
  const chosen: number[] = [];
  for (const c of candidates) {
    if (chosen.length === 4) break;
    if (chosen.every((x) => Math.min(Math.abs(x - c), L - Math.abs(x - c)) >= 2)) chosen.push(c);
  }
  if (chosen.length === 4) return chosen.sort((x, y) => x - y);
  // Equal arc length from the sharpest vertex.
  const start = candidates[0] ?? 0,
    arc = [0];
  for (let i = 1; i <= L; i++)
    arc.push(arc[i - 1] + distance(p, loop[(start + i - 1) % L], loop[(start + i) % L]));
  const out = [0, 1, 2, 3].map((q) => {
    let best = 0;
    for (let i = 0; i < L; i++)
      if (Math.abs(arc[i] - (arc[L] * q) / 4) < Math.abs(arc[best] - (arc[L] * q) / 4)) best = i;
    return (start + best) % L;
  });
  return new Set(out).size === 4
    ? out.sort((x, y) => x - y)
    : [0, 1, 2, 3].map((q) => Math.floor((q * L) / 4));
}

/** Split the given interior edges at their midpoints (1-to-2, 1-to-3 or 1-to-4 per triangle). */
function splitEdges(positions: number[], indices: number[], keys: Set<number>, n: number) {
  const mid = new Map<number, number>(),
    out: number[] = [];
  const key = (a: number, b: number) => Math.min(a, b) * n + Math.max(a, b);
  const midpoint = (a: number, b: number) => {
    const k = key(a, b);
    if (!keys.has(k)) return -1;
    let m = mid.get(k);
    if (m === undefined) {
      m = positions.length / 3;
      for (let c = 0; c < 3; c++) positions.push((positions[a * 3 + c] + positions[b * 3 + c]) / 2);
      mid.set(k, m);
    }
    return m;
  };
  for (let t = 0; t < indices.length / 3; t++) {
    const v = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]],
      m = [0, 1, 2].map((k) => midpoint(v[k], v[(k + 1) % 3])),
      count = m.filter((x) => x >= 0).length;
    if (count === 0) out.push(...v);
    else if (count === 3)
      out.push(v[0], m[0], m[2], m[0], v[1], m[1], m[2], m[1], v[2], m[0], m[1], m[2]);
    else {
      // Rotate so the pattern starts at a split edge (count 1) or ends at the unsplit edge (count 2).
      let r = 0;
      if (count === 1) r = m.findIndex((x) => x >= 0);
      else r = (m.findIndex((x) => x < 0) + 1) % 3;
      const a = v[r],
        b = v[(r + 1) % 3],
        c = v[(r + 2) % 3],
        mab = m[r],
        mbc = m[(r + 1) % 3];
      if (count === 1) out.push(a, mab, c, mab, b, c);
      else out.push(b, mbc, mab, a, mab, mbc, a, mbc, c);
    }
  }
  return { indices: out, added: mid.size };
}

/** Jacobi-preconditioned BiCGSTAB for (I − P) x = b with row-normalized weights. */
function bicgstab(
  apply: (x: Float64Array, out: Float64Array) => void,
  b: Float64Array,
  x: Float64Array,
  tolerance: number,
  maxIterations: number,
  context?: GenerationContext
): { iterations: number; residual: number } {
  const n = b.length,
    r = new Float64Array(n),
    r0 = new Float64Array(n),
    p = new Float64Array(n),
    v = new Float64Array(n),
    s = new Float64Array(n),
    t = new Float64Array(n);
  const dot = (a: Float64Array, c: Float64Array) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += a[i] * c[i];
    return sum;
  };
  const bNorm = Math.sqrt(dot(b, b)) || 1;
  apply(x, r);
  for (let i = 0; i < n; i++) r[i] = b[i] - r[i];
  r0.set(r);
  let rho = 1,
    alpha = 1,
    omega = 1,
    residual = Math.sqrt(dot(r, r)) / bNorm,
    iterations = 0;
  while (residual > tolerance && iterations < maxIterations) {
    iterations++;
    if (iterations % 64 === 0) cancelled(context);
    let rhoNew = dot(r0, r);
    if (Math.abs(rhoNew) < 1e-300 || !Number.isFinite(rhoNew)) {
      // Breakdown: restart from the current residual.
      r0.set(r);
      p.fill(0);
      v.fill(0);
      rho = alpha = omega = 1;
      rhoNew = dot(r0, r);
    }
    const beta = (rhoNew / rho) * (alpha / omega);
    for (let i = 0; i < n; i++) p[i] = r[i] + beta * (p[i] - omega * v[i]);
    apply(p, v);
    alpha = rhoNew / dot(r0, v);
    for (let i = 0; i < n; i++) s[i] = r[i] - alpha * v[i];
    const sNorm = Math.sqrt(dot(s, s)) / bNorm;
    if (sNorm <= tolerance) {
      for (let i = 0; i < n; i++) x[i] += alpha * p[i];
      residual = sNorm;
      break;
    }
    apply(s, t);
    const tt = dot(t, t);
    omega = tt > 0 ? dot(t, s) / tt : 0;
    for (let i = 0; i < n; i++) {
      x[i] += alpha * p[i] + omega * s[i];
      r[i] = s[i] - omega * t[i];
    }
    residual = Math.sqrt(dot(r, r)) / bNorm;
    rho = rhoNew;
    if (omega === 0) break;
  }
  return { iterations, residual };
}

/** Floater mean-value map of a disk onto the unit square with fixed boundary UVs. */
function floaterMap(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  boundaryUv: Map<number, [number, number]>,
  context?: GenerationContext
) {
  const n = positions.length / 3,
    table = buildEdgeTable(indices, n),
    E = table.a.length,
    wA = new Float64Array(E), // weight in row a[e] for neighbour b[e]
    wB = new Float64Array(E); // weight in row b[e] for neighbour a[e]
  for (let t = 0; t < indices.length / 3; t++)
    for (let k = 0; k < 3; k++) {
      const h = t * 3 + k,
        prev = t * 3 + ((k + 2) % 3),
        i = indices[h],
        j = indices[t * 3 + ((k + 1) % 3)],
        l = indices[prev],
        half = Math.tan(cornerAngle(positions, i, j, l) / 2);
      for (const [e, to] of [
        [table.edgeOf[h], j],
        [table.edgeOf[prev], l],
      ]) {
        const w = half / distance(positions, i, to);
        if (table.a[e] === i) wA[e] += w;
        else wB[e] += w;
      }
    }
  const row = new Int32Array(n).fill(-1);
  let rows = 0;
  for (let v = 0; v < n; v++) if (!boundaryUv.has(v)) row[v] = rows++;
  const adjacency = buildCsr(n, E * 2, (emit) => {
    for (let e = 0; e < E; e++) {
      emit(table.a[e], e);
      emit(table.b[e], e);
    }
  });
  // Normalized rows: x_i − Σ λ_ij x_j = Σ_boundary λ_ij uv_j.
  const start = new Uint32Array(rows + 1),
    cols: number[] = [],
    vals: number[] = [],
    rhsU = new Float64Array(rows),
    rhsV = new Float64Array(rows);
  for (let v = 0; v < n; v++) {
    const r = row[v];
    if (r < 0) continue;
    let total = 0;
    for (let s = adjacency.start[v]; s < adjacency.start[v + 1]; s++) {
      const e = adjacency.items[s];
      total += table.a[e] === v ? wA[e] : wB[e];
    }
    for (let s = adjacency.start[v]; s < adjacency.start[v + 1]; s++) {
      const e = adjacency.items[s],
        w = (table.a[e] === v ? wA[e] : wB[e]) / total,
        u = table.a[e] === v ? table.b[e] : table.a[e],
        fixed = boundaryUv.get(u);
      if (fixed) {
        rhsU[r] += w * fixed[0];
        rhsV[r] += w * fixed[1];
      } else {
        cols.push(row[u]);
        vals.push(w);
      }
    }
    start[r + 1] = cols.length;
  }
  const col = Int32Array.from(cols),
    val = Float64Array.from(vals);
  const apply = (x: Float64Array, out: Float64Array) => {
    for (let r = 0; r < rows; r++) {
      let sum = x[r];
      for (let s = start[r]; s < start[r + 1]; s++) sum -= val[s] * x[col[s]];
      out[r] = sum;
    }
  };
  const maxIterations = Math.max(200, Math.min(MAX_SOLVER_ITERATIONS, rows * 4));
  const u = new Float64Array(rows).fill(0.5),
    w = new Float64Array(rows).fill(0.5),
    su = bicgstab(apply, rhsU, u, SOLVER_TOLERANCE, maxIterations, context),
    sv = bicgstab(apply, rhsV, w, SOLVER_TOLERANCE, maxIterations, context);
  const uvs = new Array<number>(n * 2);
  for (let v = 0; v < n; v++) {
    const fixed = boundaryUv.get(v);
    uvs[v * 2] = fixed ? fixed[0] : u[row[v]];
    uvs[v * 2 + 1] = fixed ? fixed[1] : w[row[v]];
  }
  return {
    uvs,
    iterations: su.iterations + sv.iterations,
    residual: Math.max(su.residual, sv.residual),
  };
}

export function chartMesh(input: TriMesh, options: ChartOptions): ChartResult {
  const result: ChartResult = {
    mesh: null,
    pieces: 0,
    droppedTriangles: 0,
    genus: 0,
    boundariesBefore: 0,
    openedTriangles: 0,
    endpoints: [],
    endpointPoints: [],
    cutEdges: 0,
    cutLengthM: 0,
    splitEdges: 0,
    boundaryVertices: 0,
    corners: [],
    autoCorners: options.corners.length === 0,
    cornerPoints: [],
    flippedTriangles: 0,
    solverIterations: 0,
    solverResidual: 0,
  };
  const fail = (reason: string): ChartResult => ({ ...result, mesh: null, reason });
  const n0 = input.positions.length / 3,
    T0 = input.indices.length / 3;
  if (!T0) return fail('The mesh has no triangles.');

  // 1. Piece.
  const { components } = triangleComponents(input.indices, n0),
    areas = components.map((list) =>
      list.reduce(
        (sum, t) =>
          sum +
          triangleArea(
            input.positions,
            input.indices[t * 3],
            input.indices[t * 3 + 1],
            input.indices[t * 3 + 2]
          ),
        0
      )
    ),
    order = components.map((_, i) => i).sort((x, y) => areas[y] - areas[x] || x - y);
  result.pieces = components.length;
  if (options.piece >= components.length)
    return fail(
      `Piece ${options.piece + 1} does not exist; the mesh has ${components.length} pieces.`
    );
  const chosen = new Uint8Array(T0);
  for (const t of components[order[options.piece]]) chosen[t] = 1;
  result.droppedTriangles = T0 - components[order[options.piece]].length;
  const piece = subMesh(input.positions, input.indices, (t) => chosen[t] === 1);
  let mesh: TriMesh = { positions: piece.positions, indices: piece.indices };
  const problem = manifoldProblem(mesh);
  if (problem) return fail(problem);
  let topo = topology(mesh);
  result.genus = topo.genus;
  result.boundariesBefore = topo.loops.length;
  if (topo.loops.some((l) => !l.closed)) return fail('A boundary loop does not close.');

  // Original ids of the piece's vertices (for reporting endpoints).
  const original = new Int32Array(mesh.positions.length / 3);
  piece.map.forEach((v, old) => v >= 0 && (original[v] = old));
  let graph = graphOf(mesh.positions, mesh.indices);
  let sources: number[] = [],
    slitEnd = -1;

  // 2. Open a closed piece.
  if (topo.loops.length === 0) {
    let a: number, b: number;
    if (options.endpoints.length === 2) {
      [a, b] = options.endpoints.map((v) => (v < n0 ? piece.map[v] : -1));
      if (a < 0 || b < 0) return fail('An endpoint is not a vertex of the chosen piece.');
      if (a === b) return fail('The two endpoints must differ.');
    } else if (options.endpoints.length === 0) {
      a = farthest(dijkstra(graph, [0]).d);
      b = farthest(dijkstra(graph, [a]).d);
    } else return fail('Give two endpoints or none.');
    result.endpoints = [original[a], original[b]];
    result.endpointPoints = [point(mesh.positions, a), point(mesh.positions, b)];
    if (options.slit) {
      sources = [a];
      slitEnd = b;
    } else {
      const radius = Math.max(0, options.openingRadiusM),
        marks = [a, b].map((c) => {
          const { d } = dijkstra(graph, [c], radius),
            hit = new Uint8Array(mesh.indices.length / 3);
          for (let t = 0; t < hit.length; t++) {
            const v = [0, 1, 2].map((k) => mesh.indices[t * 3 + k]);
            if (v.includes(c) || v.every((x) => d[x] <= radius)) hit[t] = 1;
          }
          return hit;
        });
      const touched = new Uint8Array(mesh.positions.length / 3);
      for (let t = 0; t < marks[0].length; t++)
        if (marks[0][t]) for (let k = 0; k < 3; k++) touched[mesh.indices[t * 3 + k]] = 1;
      for (let t = 0; t < marks[1].length; t++)
        if (marks[1][t] && [0, 1, 2].some((k) => touched[mesh.indices[t * 3 + k]]))
          return fail('The two openings touch; reduce the opening radius or move the endpoints.');
      const pa = point(mesh.positions, a);
      const opened = subMesh(mesh.positions, mesh.indices, (t) => !marks[0][t] && !marks[1][t]);
      result.openedTriangles = mesh.indices.length / 3 - opened.indices.length / 3;
      const before = topo.chi;
      mesh = { positions: opened.positions, indices: opened.indices };
      const back = new Int32Array(mesh.positions.length / 3);
      opened.map.forEach((v, old) => v >= 0 && (back[v] = original[old]));
      for (let v = 0; v < back.length; v++) original[v] = back[v];
      if (
        manifoldProblem(mesh) ||
        (topo = topology(mesh)).loops.length !== 2 ||
        topo.chi !== before - 2
      )
        return fail('An opening is not a simple disk; reduce the opening radius.');
      graph = graphOf(mesh.positions, mesh.indices);
      // Root: the loop nearest to the first endpoint.
      let best = 0,
        bestD = Infinity;
      topo.loops.forEach((loop, i) => {
        for (const v of loop.vertices) {
          const q = point(mesh.positions, v),
            dd = Math.hypot(q[0] - pa[0], q[1] - pa[1], q[2] - pa[2]);
          if (dd < bestD) [bestD, best] = [dd, i];
        }
      });
      sources = topo.loops[best].vertices;
    }
  }
  if (!sources.length) {
    // Root: the loop with the largest perimeter.
    let best = 0,
      bestLength = -1;
    topo.loops.forEach((loop, i) => {
      let length = 0;
      for (let k = 0; k < loop.vertices.length; k++)
        length += distance(
          mesh.positions,
          loop.vertices[k],
          loop.vertices[(k + 1) % loop.vertices.length]
        );
      if (length > bestLength) [bestLength, best] = [length, i];
    });
    sources = topo.loops[best].vertices;
  }
  cancelled(options.context);

  // 3. Cut graph.
  const { table } = graph,
    E = table.a.length,
    F = mesh.indices.length / 3,
    { d, parent } = dijkstra(graph, sources),
    inCut = new Uint8Array(E).fill(1),
    interior: number[] = [];
  for (let e = 0; e < E; e++) if (edgeCount(table, e) === 2) interior.push(e);
  const sigma = (e: number) => d[table.a[e]] + d[table.b[e]] + graph.length[e];
  interior.sort((x, y) => sigma(y) - sigma(x) || x - y);
  const faces = new DisjointSets(F);
  for (const e of interior) {
    const f1 = (table.halfEdges[table.start[e]] / 3) | 0,
      f2 = (table.halfEdges[table.start[e] + 1] / 3) | 0;
    if (faces.union(f1, f2)) inCut[e] = 0;
  }
  const degree = new Uint32Array(graph.n);
  for (let e = 0; e < E; e++) if (inCut[e]) (degree[table.a[e]]++, degree[table.b[e]]++);
  const stack: number[] = [];
  for (let v = 0; v < graph.n; v++) if (degree[v] === 1) stack.push(v);
  while (stack.length) {
    const v = stack.pop()!;
    if (degree[v] !== 1) continue;
    for (let s = graph.adjacency.start[v]; s < graph.adjacency.start[v + 1]; s++) {
      const e = graph.adjacency.items[s];
      if (!inCut[e]) continue;
      inCut[e] = 0;
      degree[v]--;
      const w = other(graph, e, v);
      if (--degree[w] === 1) stack.push(w);
      break;
    }
  }
  const addPath = (v: number) => {
    while (parent[v] >= 0) {
      const e = parent[v];
      if (!inCut[e]) ((inCut[e] = 1), degree[table.a[e]]++, degree[table.b[e]]++);
      v = other(graph, e, v);
    }
  };
  if (slitEnd >= 0) addPath(slitEnd);
  // Join every cut component that misses the root to it along the distance tree.
  const join = new DisjointSets(graph.n);
  for (let e = 0; e < E; e++) if (inCut[e]) join.union(table.a[e], table.b[e]);
  for (let i = 1; i < sources.length; i++) join.union(sources[0], sources[i]);
  const nearest = new Map<number, number>();
  for (let v = 0; v < graph.n; v++) {
    if (!degree[v]) continue;
    const root = join.find(v);
    if (root === join.find(sources[0])) continue;
    const seen = nearest.get(root);
    if (seen === undefined || d[v] < d[seen]) nearest.set(root, v);
  }
  for (const v of [...nearest.values()].sort((x, y) => x - y)) addPath(v);

  // Cut: interior cut edges lose their pairing; every fan gets its own vertex.
  const twin = manifoldTwins(mesh.indices, table);
  for (let e = 0; e < E; e++) {
    if (!inCut[e] || edgeCount(table, e) !== 2) continue;
    result.cutEdges++;
    result.cutLengthM += graph.length[e];
    twin[table.halfEdges[table.start[e]]] = -1;
    twin[table.halfEdges[table.start[e] + 1]] = -1;
  }
  const cutMesh = splitFans(mesh, twin).mesh,
    disk = topology(cutMesh);
  if (disk.loops.length !== 1 || disk.chi !== 1 || !disk.loops[0].closed)
    return fail('Cutting did not produce a single disk (internal check failed).');
  const loop = disk.loops[0].vertices,
    L = loop.length;
  result.boundaryVertices = L;
  if (L < 4) return fail('The disk boundary has fewer than four vertices.');
  cancelled(options.context);

  // 4. Corners and sides.
  let corners: number[];
  if (options.corners.length === 0)
    corners =
      cutEndCorners(mesh, table, inCut, topo, slitEnd, cutMesh.positions, loop) ??
      autoCorners(cutMesh.positions, cutMesh.indices, loop);
  else if (
    options.corners.length === 4 &&
    options.corners.every(
      (c, i) => Number.isInteger(c) && c >= 0 && c < L && (i === 0 || c > options.corners[i - 1])
    )
  )
    corners = [...options.corners];
  else return fail(`Corners must be four increasing positions below ${L}.`);
  result.corners = corners;
  const ordered = [0, 1, 2, 3].map((s) => corners[(s + options.rotate) % 4]);
  result.cornerPoints = ordered.map((c) => point(cutMesh.positions, loop[c]));
  const sideMask = new Map<number, number>(),
    boundaryUv = new Map<number, [number, number]>();
  for (let s = 0; s < 4; s++) {
    const from = ordered[s],
      to = ordered[(s + 1) % 4],
      count = ((to - from + L) % L) + 1,
      arc = [0];
    for (let k = 1; k < count; k++)
      arc.push(
        arc[k - 1] + distance(cutMesh.positions, loop[(from + k - 1) % L], loop[(from + k) % L])
      );
    const total = arc[count - 1];
    for (let k = 0; k < count; k++) {
      const v = loop[(from + k) % L];
      sideMask.set(v, (sideMask.get(v) ?? 0) | (1 << s));
      if (k === count - 1) continue; // the next side places its first corner
      const t = k === 0 ? 0 : total > 0 ? arc[k] / total : k / (count - 1);
      boundaryUv.set(v, s === 0 ? [t, 0] : s === 1 ? [1, t] : s === 2 ? [1 - t, 1] : [0, 1 - t]);
    }
  }
  // Interior edges between two vertices of one side would collapse onto that side: split them.
  const cutTable = buildEdgeTable(cutMesh.indices, cutMesh.positions.length / 3),
    offending = new Set<number>(),
    nCut = cutMesh.positions.length / 3;
  for (let e = 0; e < cutTable.a.length; e++) {
    if (edgeCount(cutTable, e) !== 2) continue;
    const ma = sideMask.get(cutTable.a[e]) ?? 0,
      mb = sideMask.get(cutTable.b[e]) ?? 0;
    if (ma & mb)
      offending.add(
        Math.min(cutTable.a[e], cutTable.b[e]) * nCut + Math.max(cutTable.a[e], cutTable.b[e])
      );
  }
  const positions = cutMesh.positions.slice();
  let indices = cutMesh.indices;
  if (offending.size) {
    const split = splitEdges(positions, indices, offending, nCut);
    indices = split.indices;
    result.splitEdges = split.added;
  }
  cancelled(options.context);

  // 5. Mean-value map.
  const map = floaterMap(positions, indices, boundaryUv, options.context);
  result.solverIterations = map.iterations;
  result.solverResidual = map.residual;
  for (let t = 0; t < indices.length / 3; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => indices[t * 3 + k]),
      det =
        (map.uvs[b * 2] - map.uvs[a * 2]) * (map.uvs[c * 2 + 1] - map.uvs[a * 2 + 1]) -
        (map.uvs[b * 2 + 1] - map.uvs[a * 2 + 1]) * (map.uvs[c * 2] - map.uvs[a * 2]);
    if (!(det > 1e-14)) result.flippedTriangles++;
  }
  return { ...result, mesh: { positions, indices, uvs: map.uvs } };
}

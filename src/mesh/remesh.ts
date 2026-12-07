/**
 * Isotropic remeshing toward a target edge length L (Botsch and Kobbelt 2004, "A remeshing
 * approach to multiresolution modeling"): per iteration, split edges longer than 4/3 L, collapse
 * edges shorter than 4/5 L, flip edges to bring valences toward 6 (4 on boundaries), move vertices
 * tangentially to the centroid of their neighbours and project them onto the input surface.
 * Boundary edges and crease lines (dihedral angle at or above the crease angle, chains at least
 * 2 L long; see `creaseLines`) form feature lines: they are split at midpoints and only merged
 * along the same line; corner vertices (line
 * ends, junctions, sharp turns) never move. Input must be a consistently oriented manifold.
 */
import type { GenerationContext } from '../core/types';
import { buildEdgeTable, edgeCount, isCollapsed, triangleArea } from './analysis';
import { buildTriangleBvh, closestPoint } from './bvh';
import { manifoldProblem } from './chart';
import { creaseLines } from './cleanup';
import { compactMesh, type TriMesh } from './topology';

export const REMESH_METHOD = 'isotropic-botsch-kobbelt-2004/v1';
const KEY = 2 ** 24;

export interface RemeshOptions {
  targetEdgeM: number;
  iterations: number;
  creaseAngleRad: number;
  /** Refuse when the expected output (area over the area of an equilateral triangle of side L) is larger. */
  maxTriangles: number;
  context?: GenerationContext;
}
export interface RemeshResult {
  /** Null when the mesh was not remeshed (`reason` says why). */
  mesh: TriMesh | null;
  reason: string | null;
  estimatedTriangles: number;
  splits: number;
  collapses: number;
  flips: number;
  boundaryEdges: number;
  creaseEdges: number;
  /** Crease-angle edges ignored as short or branching fragments. */
  creaseFragmentEdges: number;
  corners: number;
}
export interface EdgeLengthStats {
  edges: number;
  meanM: number;
  minM: number;
  maxM: number;
  /** Fraction of edges with length in [4/5 L, 4/3 L]. */
  withinBand: number;
  /** Fraction of interior vertices with valence 6. */
  valence6: number;
}

function checkpoint(context: GenerationContext | undefined, fraction: number, label: string) {
  if (context?.cancelled?.()) throw new DOMException('Mesh stage cancelled.', 'AbortError');
  context?.progress?.(fraction, label);
}

/** Edge lengths against a target L and interior valence-6 share. */
export function edgeLengthStats(mesh: TriMesh, targetEdgeM: number): EdgeLengthStats {
  const n = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, n),
    p = mesh.positions,
    valence = new Uint32Array(n),
    boundary = new Uint8Array(n);
  let sum = 0,
    min = Infinity,
    max = 0,
    within = 0;
  for (let e = 0; e < table.a.length; e++) {
    const a = table.a[e],
      b = table.b[e],
      l = Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
    sum += l;
    min = Math.min(min, l);
    max = Math.max(max, l);
    if (l >= 0.8 * targetEdgeM && l <= (4 / 3) * targetEdgeM) within++;
    valence[a]++;
    valence[b]++;
    if (edgeCount(table, e) === 1) boundary[a] = boundary[b] = 1;
  }
  let interior = 0,
    six = 0;
  for (let v = 0; v < n; v++)
    if (valence[v] && !boundary[v]) {
      interior++;
      if (valence[v] === 6) six++;
    }
  const edges = table.a.length;
  return {
    edges,
    meanM: edges ? sum / edges : 0,
    minM: edges ? min : 0,
    maxM: max,
    withinBand: edges ? within / edges : 0,
    valence6: interior ? six / interior : 0,
  };
}

export function remeshIsotropic(input: TriMesh, options: RemeshOptions): RemeshResult {
  const L = options.targetEdgeM,
    result: RemeshResult = {
      mesh: null,
      reason: null,
      estimatedTriangles: 0,
      splits: 0,
      collapses: 0,
      flips: 0,
      boundaryEdges: 0,
      creaseEdges: 0,
      creaseFragmentEdges: 0,
      corners: 0,
    };
  const refuse = (reason: string): RemeshResult => ({ ...result, mesh: null, reason });
  if (!(L > 0)) return refuse('The target edge length must be positive.');
  if (!input.indices.length) return refuse('The mesh has no triangles.');
  const problem = manifoldProblem(input, 'mesh');
  if (problem) return refuse(problem);
  let area = 0;
  for (let t = 0; t < input.indices.length / 3; t++)
    area += triangleArea(
      input.positions,
      input.indices[t * 3],
      input.indices[t * 3 + 1],
      input.indices[t * 3 + 2]
    );
  result.estimatedTriangles = Math.round(area / ((Math.sqrt(3) / 4) * L * L));
  if (result.estimatedTriangles > options.maxTriangles)
    return refuse(
      `The target edge length gives about ${result.estimatedTriangles} triangles, more than the ${options.maxTriangles} limit; use a longer edge length.`
    );

  const high = (4 / 3) * L,
    low = 0.8 * L,
    cosCrease = Math.cos(options.creaseAngleRad),
    P: number[] = input.positions.slice(),
    T: number[] = input.indices.slice(),
    vt: number[][] = Array.from({ length: P.length / 3 }, () => []),
    dir = new Map<number, number>(),
    crease = new Set<number>(),
    corner: number[] = [],
    tooMany = 4 * options.maxTriangles + input.indices.length / 3;
  let live = 0;
  const key = (a: number, b: number) => a * KEY + b,
    ukey = (a: number, b: number) => (a < b ? a * KEY + b : b * KEY + a);
  const put = (t: number, a: number, b: number, c: number) => {
    T[t * 3] = a;
    T[t * 3 + 1] = b;
    T[t * 3 + 2] = c;
    dir.set(key(a, b), t * 3);
    dir.set(key(b, c), t * 3 + 1);
    dir.set(key(c, a), t * 3 + 2);
    vt[a].push(t);
    vt[b].push(t);
    vt[c].push(t);
    live++;
  };
  const clear = (t: number) => {
    const a = T[t * 3],
      b = T[t * 3 + 1],
      c = T[t * 3 + 2];
    dir.delete(key(a, b));
    dir.delete(key(b, c));
    dir.delete(key(c, a));
    for (const v of [a, b, c]) {
      const list = vt[v],
        i = list.indexOf(t);
      list[i] = list[list.length - 1];
      list.pop();
    }
    T[t * 3] = T[t * 3 + 1] = T[t * 3 + 2] = -1;
    live--;
  };
  const newTriangle = () => {
    T.push(-1, -1, -1);
    return T.length / 3 - 1;
  };
  const third = (h: number) => T[h - (h % 3) + (((h % 3) + 2) % 3)];
  const length = (a: number, b: number) =>
    Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
  const boundaryEdge = (a: number, b: number) => dir.has(key(a, b)) !== dir.has(key(b, a));
  const edgeExists = (a: number, b: number) => dir.has(key(a, b)) || dir.has(key(b, a));
  const feature = (a: number, b: number) => boundaryEdge(a, b) || crease.has(ukey(a, b));
  const ring = (v: number): number[] => {
    const out: number[] = [];
    for (const t of vt[v])
      for (let k = 0; k < 3; k++) {
        const w = T[t * 3 + k];
        if (w !== v && !out.includes(w)) out.push(w);
      }
    return out;
  };
  const featureNeighbors = (v: number) => ring(v).filter((w) => feature(v, w));
  const onBoundary = (v: number) => ring(v).some((w) => boundaryEdge(v, w));
  const normal = (a: number, b: number, c: number, pa = a, pos?: number[]) => {
    // Triangle normal (twice the area) with vertex `pa` read from `pos` when given.
    const q = (v: number, axis: number) => (pos && v === pa ? pos[axis] : P[v * 3 + axis]);
    const ux = q(b, 0) - q(a, 0),
      uy = q(b, 1) - q(a, 1),
      uz = q(b, 2) - q(a, 2),
      wx = q(c, 0) - q(a, 0),
      wy = q(c, 1) - q(a, 1),
      wz = q(c, 2) - q(a, 2);
    return [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
  };
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const tinyArea = 1e-12 * L * L;

  for (let t = 0; t < T.length / 3; t++) put(t, T[t * 3], T[t * 3 + 1], T[t * 3 + 2]);
  // Crease lines at least 2 L long; boundary edges are features by definition.
  const lines = creaseLines(input, options.creaseAngleRad, 2 * L);
  for (let i = 0; i < lines.pairs.length; i += 2)
    crease.add(ukey(lines.pairs[i], lines.pairs[i + 1]));
  result.creaseEdges = lines.pairs.length / 2;
  result.creaseFragmentEdges = lines.rawEdges - result.creaseEdges;
  for (const k of dir.keys()) {
    const a = Math.floor(k / KEY),
      b = k - a * KEY;
    if (!dir.has(key(b, a))) result.boundaryEdges++;
  }
  for (let v = 0; v < P.length / 3; v++) {
    const lines = vt[v].length ? featureNeighbors(v) : [];
    let isCorner = lines.length === 1 || lines.length > 2;
    if (lines.length === 2) {
      const [u, w] = lines,
        d1 = [0, 1, 2].map((k) => P[v * 3 + k] - P[u * 3 + k]),
        d2 = [0, 1, 2].map((k) => P[w * 3 + k] - P[v * 3 + k]),
        l = Math.hypot(...d1) * Math.hypot(...d2);
      isCorner = !(l > 0) || dot(d1, d2) <= cosCrease * l;
    }
    corner.push(isCorner ? 1 : 0);
    result.corners += isCorner ? 1 : 0;
  }

  const edgesWhere = (test: (a: number, b: number) => boolean): number[] => {
    const list: number[] = [];
    for (let t = 0; t < T.length / 3; t++) {
      if (T[t * 3] < 0) continue;
      for (let k = 0; k < 3; k++) {
        const a = T[t * 3 + k],
          b = T[t * 3 + ((k + 1) % 3)];
        if ((a < b || !dir.has(key(b, a))) && test(a, b)) list.push(a, b);
      }
    }
    return list;
  };

  const split = (a: number, b: number) => {
    const m = P.length / 3;
    for (let k = 0; k < 3; k++) P.push((P[a * 3 + k] + P[b * 3 + k]) / 2);
    vt.push([]);
    corner.push(0);
    const h1 = dir.get(key(a, b)),
      h2 = dir.get(key(b, a)),
      wasCrease = crease.delete(ukey(a, b));
    if (h1 !== undefined) {
      const t = (h1 / 3) | 0,
        c = third(h1);
      clear(t);
      put(t, a, m, c);
      put(newTriangle(), m, b, c);
    }
    if (h2 !== undefined) {
      const t = (h2 / 3) | 0,
        d = third(h2);
      clear(t);
      put(t, b, m, d);
      put(newTriangle(), m, a, d);
    }
    if (wasCrease) {
      crease.add(ukey(a, m));
      crease.add(ukey(m, b));
    }
    result.splits++;
  };

  const tryCollapse = (a: number, b: number): boolean => {
    if (corner[a] && corner[b]) return false;
    const onLine = feature(a, b),
      fa = corner[a] === 1 || featureNeighbors(a).length > 0,
      fb = corner[b] === 1 || featureNeighbors(b).length > 0;
    let keep: number, remove: number;
    const target: number[] = [];
    if (onLine) {
      [keep, remove] = corner[b] ? [b, a] : [a, b];
      if (featureNeighbors(remove).length !== 2) return false;
    } else if (fa && fb) return false;
    else [keep, remove] = fb ? [b, a] : [a, b];
    if (onLine || fa || fb) for (let k = 0; k < 3; k++) target.push(P[keep * 3 + k]);
    else for (let k = 0; k < 3; k++) target.push((P[a * 3 + k] + P[b * 3 + k]) / 2);
    const ringK = ring(keep),
      ringR = ring(remove),
      common = ringK.filter((x) => x !== remove && ringR.includes(x));
    if (common.length !== (boundaryEdge(a, b) ? 1 : 2)) return false;
    for (const c of common) if (vt[c].length - 1 < (onBoundary(c) ? 1 : 3)) return false;
    const merged = new Set([...ringK, ...ringR]);
    merged.delete(keep);
    merged.delete(remove);
    if (merged.size < 3 && !onBoundary(keep) && !onBoundary(remove)) return false;
    for (const x of merged)
      if (
        Math.hypot(P[x * 3] - target[0], P[x * 3 + 1] - target[1], P[x * 3 + 2] - target[2]) > high
      )
        return false;
    for (const t of [...vt[keep], ...vt[remove]]) {
      const tri = [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]];
      if (tri.includes(keep) && tri.includes(remove)) continue;
      const before = normal(tri[0], tri[1], tri[2]),
        moved = tri.map((v) => (v === remove ? keep : v)),
        after = normal(moved[0], moved[1], moved[2], keep, target);
      if (Math.hypot(...after) < tinyArea || dot(before, after) <= 0) return false;
    }
    const creaseNeighbors = ringR.filter((x) => crease.has(ukey(remove, x)));
    for (const t of vt[remove].slice())
      if (T[t * 3] === keep || T[t * 3 + 1] === keep || T[t * 3 + 2] === keep) clear(t);
    for (const t of vt[remove].slice()) {
      const tri = [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]].map((v) => (v === remove ? keep : v));
      clear(t);
      put(t, tri[0], tri[1], tri[2]);
    }
    for (const x of creaseNeighbors) {
      crease.delete(ukey(remove, x));
      if (x !== keep) crease.add(ukey(keep, x));
    }
    for (let k = 0; k < 3; k++) P[keep * 3 + k] = target[k];
    result.collapses++;
    return true;
  };

  const flipPass = () => {
    for (let t = 0; t < T.length / 3; t++) {
      for (let k = 0; k < 3; k++) {
        if (T[t * 3] < 0) break;
        const a = T[t * 3 + k],
          b = T[t * 3 + ((k + 1) % 3)];
        if (a > b || crease.has(ukey(a, b))) continue;
        const h2 = dir.get(key(b, a));
        if (h2 === undefined) continue;
        const h1 = t * 3 + k,
          c = third(h1),
          d = third(h2);
        if (c === d || edgeExists(c, d)) continue;
        const deviation = (v: number, change: number) =>
          (ring(v).length + change - (onBoundary(v) ? 4 : 6)) ** 2;
        const before = deviation(a, 0) + deviation(b, 0) + deviation(c, 0) + deviation(d, 0),
          after = deviation(a, -1) + deviation(b, -1) + deviation(c, 1) + deviation(d, 1);
        if (after >= before) continue;
        const n1 = normal(a, b, c),
          n2 = normal(b, a, d),
          l1 = Math.hypot(...n1),
          l2 = Math.hypot(...n2);
        if (!(l1 > 0 && l2 > 0) || dot(n1, n2) <= cosCrease * l1 * l2) continue;
        const mean = [0, 1, 2].map((i) => n1[i] / l1 + n2[i] / l2),
          m1 = normal(a, d, c),
          m2 = normal(b, c, d);
        if (
          Math.hypot(...m1) < tinyArea ||
          Math.hypot(...m2) < tinyArea ||
          dot(m1, mean) <= 0 ||
          dot(m2, mean) <= 0
        )
          continue;
        const t2 = (h2 / 3) | 0;
        clear(t);
        clear(t2);
        put(t, a, d, c);
        put(t2, b, c, d);
        result.flips++;
      }
    }
  };

  const reference = buildTriangleBvh(Float64Array.from(input.positions), input.indices),
    projected = new Float64Array(3),
    stack = new Int32Array(256);
  const relax = () => {
    const count = P.length / 3,
      next = new Float64Array(P),
      moved: number[] = [];
    for (let v = 0; v < count; v++) {
      if (!vt[v].length || corner[v] || featureNeighbors(v).length) continue;
      const neighbors = ring(v),
        q = [0, 0, 0],
        n = [0, 0, 0];
      for (const w of neighbors)
        for (let k = 0; k < 3; k++) q[k] += P[w * 3 + k] / neighbors.length;
      for (const t of vt[v]) {
        const m = normal(T[t * 3], T[t * 3 + 1], T[t * 3 + 2]);
        for (let k = 0; k < 3; k++) n[k] += m[k];
      }
      const ln = Math.hypot(...n);
      if (!(ln > 0)) continue;
      const d = [0, 1, 2].map((k) => q[k] - P[v * 3 + k]),
        along = dot(d, n) / (ln * ln);
      for (let k = 0; k < 3; k++) next[v * 3 + k] = P[v * 3 + k] + d[k] - along * n[k];
      moved.push(v);
    }
    for (const v of moved) {
      closestPoint(reference, next[v * 3], next[v * 3 + 1], next[v * 3 + 2], projected, stack);
      for (let k = 0; k < 3; k++) P[v * 3 + k] = projected[k];
    }
  };

  const iterations = Math.max(1, Math.round(options.iterations));
  for (let it = 0; it < iterations; it++) {
    checkpoint(options.context, it / iterations, `Remeshing (iteration ${it + 1})`);
    for (let pass = 0; pass < 64; pass++) {
      const list = edgesWhere((a, b) => length(a, b) > high);
      if (!list.length) break;
      for (let i = 0; i < list.length; i += 2) {
        if (edgeExists(list[i], list[i + 1])) split(list[i], list[i + 1]);
        if (live > tooMany) return refuse('Splitting exceeded the working triangle limit.');
      }
    }
    for (let pass = 0; pass < 16; pass++) {
      const list = edgesWhere((a, b) => length(a, b) < low);
      let changed = false;
      for (let i = 0; i < list.length; i += 2) {
        const a = list[i],
          b = list[i + 1];
        if (vt[a].length && vt[b].length && edgeExists(a, b) && length(a, b) < low)
          changed = tryCollapse(a, b) || changed;
      }
      if (!changed) break;
    }
    flipPass();
    relax();
  }
  checkpoint(options.context, 1, 'Remeshing (checks)');

  const indices: number[] = [];
  for (let t = 0; t < T.length / 3; t++)
    if (T[t * 3] >= 0) indices.push(T[t * 3], T[t * 3 + 1], T[t * 3 + 2]);
  const out = compactMesh({ positions: P, indices }).mesh,
    failure = outputProblem(input, out);
  if (failure) return refuse(failure);
  return { ...result, mesh: out };
}

/** Sanity checks on the remeshed output: manifold, oriented, same Euler characteristic and loops. */
function outputProblem(input: TriMesh, out: TriMesh): string | null {
  const count = (mesh: TriMesh) => {
    const n = mesh.positions.length / 3,
      table = buildEdgeTable(mesh.indices, n);
    let boundary = 0,
      bad = 0;
    for (let t = 0; t < mesh.indices.length / 3; t++) if (isCollapsed(mesh.indices, t)) bad++;
    for (let e = 0; e < table.a.length; e++) {
      const c = edgeCount(table, e);
      if (c === 1) boundary++;
      else if (c > 2 || table.orientation[e] !== 0) bad++;
    }
    return { chi: n - table.a.length + mesh.indices.length / 3, boundary, bad };
  };
  const before = count(input),
    after = count(out);
  if (after.bad) return 'Internal check failed: the remeshed surface is not an oriented manifold.';
  if (after.chi !== before.chi)
    return 'Internal check failed: remeshing changed the topology (Euler characteristic).';
  if ((after.boundary === 0) !== (before.boundary === 0))
    return 'Internal check failed: remeshing opened or closed the surface.';
  if (manifoldProblem(out, 'remeshed surface'))
    return 'Internal check failed: non-manifold vertices.';
  return null;
}

/**
 * Knit-scale cleanup on centered-meter triangle buffers: crease detection, deviation-bounded
 * Taubin smoothing, ragged-boundary cleanup and a tiny-feature report. Lengths that depend on
 * the knitted loop size are passed in meters by the caller (multiples of the knit scale).
 */
import { buildEdgeTable, edgeCount, isCollapsed, type EdgeTable } from './analysis';
import { buildCsr } from './sort';
import { boundaryLoops, compactMesh, triangleComponents, type TriMesh } from './topology';

type V3 = [number, number, number];
const at = (p: ArrayLike<number>, v: number): V3 => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (u: V3, v: V3): V3 => [
  u[1] * v[2] - u[2] * v[1],
  u[2] * v[0] - u[0] * v[2],
  u[0] * v[1] - u[1] * v[0],
];
const dot = (u: V3, v: V3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const norm = (u: V3) => Math.hypot(u[0], u[1], u[2]);
const angleBetween = (u: V3, v: V3) => {
  const l = norm(u) * norm(v);
  return l > 0 ? Math.acos(Math.max(-1, Math.min(1, dot(u, v) / l))) : 0;
};

function triangleNormal(p: ArrayLike<number>, indices: ArrayLike<number>, t: number): V3 {
  const a = at(p, indices[t * 3]);
  return cross(sub(at(p, indices[t * 3 + 1]), a), sub(at(p, indices[t * 3 + 2]), a));
}

/**
 * Crease edges: two-sided edges whose dihedral angle (between the oriented triangle normals)
 * is at least `angleRad`. Returns endpoint pairs and the number of crease edges at each vertex.
 */
export function creaseEdges(
  mesh: TriMesh,
  angleRad: number,
  table: EdgeTable = buildEdgeTable(mesh.indices, mesh.positions.length / 3)
): { pairs: number[]; degree: Uint16Array; lengthM: number } {
  const pairs: number[] = [],
    degree = new Uint16Array(mesh.positions.length / 3);
  let lengthM = 0;
  for (let e = 0; e < table.a.length; e++) {
    if (edgeCount(table, e) !== 2) continue;
    const h = table.halfEdges[table.start[e]],
      g = table.halfEdges[table.start[e] + 1],
      n1 = triangleNormal(mesh.positions, mesh.indices, (h / 3) | 0);
    let n2 = triangleNormal(mesh.positions, mesh.indices, (g / 3) | 0);
    // With inconsistent winding the second normal points the other way.
    if (mesh.indices[h] === mesh.indices[g]) n2 = [-n2[0], -n2[1], -n2[2]];
    if (angleBetween(n1, n2) < angleRad) continue;
    const a = table.a[e],
      b = table.b[e];
    pairs.push(a, b);
    degree[a]++;
    degree[b]++;
    lengthM += norm(sub(at(mesh.positions, a), at(mesh.positions, b)));
  }
  return { pairs, degree, lengthM };
}

/** Largest turn between consecutive edges that still continues one crease line. */
export const CREASE_LINE_TURN_RAD = Math.PI / 4;
/**
 * Crease lines: crease edges (see `creaseEdges`) grouped into chains that end at vertices with
 * crease degree other than 2 and at turns of `CREASE_LINE_TURN_RAD` or more. Chains shorter than
 * `minLineM` are dropped as noise (surface noise gives short zig-zag fragments and branching
 * networks; real creases run on). With `minLineM` 0 every crease edge is kept.
 */
export function creaseLines(
  mesh: TriMesh,
  angleRad: number,
  minLineM: number,
  table: EdgeTable = buildEdgeTable(mesh.indices, mesh.positions.length / 3)
): { pairs: number[]; degree: Uint16Array; lengthM: number; rawEdges: number } {
  const raw = creaseEdges(mesh, angleRad, table),
    edges = raw.pairs.length / 2;
  if (!(minLineM > 0)) return { ...raw, rawEdges: edges };
  const p = mesh.positions,
    incident = new Map<number, number[]>();
  for (let i = 0; i < edges; i++)
    for (const v of [raw.pairs[i * 2], raw.pairs[i * 2 + 1]]) {
      const list = incident.get(v);
      if (list) list.push(i);
      else incident.set(v, [i]);
    }
  const other = (i: number, v: number) => raw.pairs[i * 2] + raw.pairs[i * 2 + 1] - v,
    length = (i: number) => norm(sub(at(p, raw.pairs[i * 2]), at(p, raw.pairs[i * 2 + 1])));
  // Continue from edge i at its end v to the single other crease edge, if the turn is small.
  const continues = (i: number, v: number): number => {
    const list = incident.get(v)!;
    if (list.length !== 2) return -1;
    const j = list[0] === i ? list[1] : list[0],
      u = other(i, v),
      w = other(j, v);
    return angleBetween(sub(at(p, v), at(p, u)), sub(at(p, w), at(p, v))) < CREASE_LINE_TURN_RAD
      ? j
      : -1;
  };
  const seen = new Uint8Array(edges),
    pairs: number[] = [],
    degree = new Uint16Array(p.length / 3);
  let lengthM = 0;
  for (let i = 0; i < edges; i++) {
    if (seen[i]) continue;
    seen[i] = 1;
    const chain = [i];
    for (const start of [raw.pairs[i * 2], raw.pairs[i * 2 + 1]]) {
      let edge = i,
        v = start;
      for (;;) {
        const next = continues(edge, v);
        if (next < 0 || seen[next]) break;
        seen[next] = 1;
        chain.push(next);
        v = other(next, v);
        edge = next;
      }
    }
    const total = chain.reduce((sum, j) => sum + length(j), 0);
    if (total < minLineM) continue;
    lengthM += total;
    for (const j of chain) {
      const a = raw.pairs[j * 2],
        b = raw.pairs[j * 2 + 1];
      pairs.push(a, b);
      degree[a]++;
      degree[b]++;
    }
  }
  return { pairs, degree, lengthM, rawEdges: edges };
}

/** Sum of incident triangle corner angles at each vertex. */
export function angleSums(mesh: TriMesh): Float64Array {
  const sums = new Float64Array(mesh.positions.length / 3);
  for (let t = 0; t < mesh.indices.length / 3; t++) {
    if (isCollapsed(mesh.indices, t)) continue;
    for (let k = 0; k < 3; k++) {
      const v = mesh.indices[t * 3 + k],
        p = at(mesh.positions, v);
      sums[v] += angleBetween(
        sub(at(mesh.positions, mesh.indices[t * 3 + ((k + 1) % 3)]), p),
        sub(at(mesh.positions, mesh.indices[t * 3 + ((k + 2) % 3)]), p)
      );
    }
  }
  return sums;
}

function neighborsCsr(indices: ArrayLike<number>, vertexCount: number, table: EdgeTable) {
  return buildCsr(vertexCount, table.a.length * 2, (emit) => {
    for (let e = 0; e < table.a.length; e++) {
      emit(table.a[e], table.b[e]);
      emit(table.b[e], table.a[e]);
    }
  });
}
/** Edge id of {v, w} by binary search in the sorted table, or −1. */
function findEdge(table: EdgeTable, v: number, w: number): number {
  const a = Math.min(v, w),
    b = Math.max(v, w);
  let lo = 0,
    hi = table.a.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1,
      c = table.a[mid] - a || table.b[mid] - b;
    if (c === 0) return mid;
    if (c < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
function boundaryFlags(table: EdgeTable, vertexCount: number): Uint8Array {
  const flags = new Uint8Array(vertexCount);
  for (let e = 0; e < table.a.length; e++)
    if (edgeCount(table, e) !== 2) flags[table.a[e]] = flags[table.b[e]] = 1;
  return flags;
}

export interface SmoothResult {
  mesh: TriMesh;
  movedVertices: number;
  clampedVertices: number;
  maxMoveM: number;
  creaseEdges: number;
  fixedVertices: number;
}
/**
 * Taubin λ|μ smoothing (λ = 0.5, μ = −0.53, uniform weights; Taubin 1995) that suppresses noise
 * shorter than a few edges with little shrinkage. Every vertex stays within `maxDeviationM` of its
 * input position (displacements are clamped after each step). Boundary and non-manifold vertices
 * stay fixed; vertices on exactly two crease edges move only along the crease, and crease corners
 * stay fixed.
 */
export function taubinSmooth(
  mesh: TriMesh,
  options: {
    iterations: number;
    maxDeviationM: number;
    creaseAngleRad: number;
    /** Shortest crease line kept (see `creaseLines`); 0 keeps every crease edge. */
    minCreaseLineM?: number;
  }
): SmoothResult {
  const count = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, count),
    neighbors = neighborsCsr(mesh.indices, count, table),
    boundary = boundaryFlags(table, count),
    creases = creaseLines(mesh, options.creaseAngleRad, options.minCreaseLineM ?? 0, table),
    creaseNeighbors: number[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < creases.pairs.length; i += 2) {
    creaseNeighbors[creases.pairs[i]].push(creases.pairs[i + 1]);
    creaseNeighbors[creases.pairs[i + 1]].push(creases.pairs[i]);
  }
  const used = new Uint8Array(count);
  for (const v of mesh.indices) used[v] = 1;
  const fixed = new Uint8Array(count);
  let fixedVertices = 0;
  for (let v = 0; v < count; v++) {
    const degree = creases.degree[v];
    fixed[v] = !used[v] || boundary[v] || (degree > 0 && degree !== 2) ? 1 : 0;
    fixedVertices += used[v] && fixed[v] ? 1 : 0;
  }
  const original = Float64Array.from(mesh.positions),
    p = Float64Array.from(mesh.positions),
    next = new Float64Array(p.length),
    clamped = new Uint8Array(count),
    limit = options.maxDeviationM;
  const step = (factor: number) => {
    next.set(p);
    for (let v = 0; v < count; v++) {
      if (fixed[v]) continue;
      const list =
        creases.degree[v] === 2
          ? creaseNeighbors[v]
          : Array.from(neighbors.items.subarray(neighbors.start[v], neighbors.start[v + 1]));
      if (!list.length) continue;
      for (let axis = 0; axis < 3; axis++) {
        let mean = 0;
        for (const w of list) mean += p[w * 3 + axis];
        mean /= list.length;
        next[v * 3 + axis] = p[v * 3 + axis] + factor * (mean - p[v * 3 + axis]);
      }
      const d = [0, 1, 2].map((axis) => next[v * 3 + axis] - original[v * 3 + axis]),
        length = Math.hypot(d[0], d[1], d[2]);
      if (length > limit) {
        for (let axis = 0; axis < 3; axis++)
          next[v * 3 + axis] = original[v * 3 + axis] + (d[axis] * limit) / length;
        clamped[v] = 1;
      }
    }
    p.set(next);
  };
  for (let i = 0; i < options.iterations; i++) {
    step(0.5);
    step(-0.53);
  }
  let movedVertices = 0,
    clampedVertices = 0,
    maxMoveM = 0;
  for (let v = 0; v < count; v++) {
    const d = Math.hypot(
      p[v * 3] - original[v * 3],
      p[v * 3 + 1] - original[v * 3 + 1],
      p[v * 3 + 2] - original[v * 3 + 2]
    );
    if (d > 0) movedVertices++;
    clampedVertices += clamped[v];
    maxMoveM = Math.max(maxMoveM, d);
  }
  return {
    mesh: { ...mesh, positions: Array.from(p) },
    movedVertices,
    clampedVertices,
    maxMoveM,
    creaseEdges: creases.pairs.length / 2,
    fixedVertices,
  };
}

export interface BoundaryCleanupResult {
  mesh: TriMesh;
  teethRemoved: number;
  notchesFilled: number;
  smoothedVertices: number;
  maxMoveM: number;
  corners: number;
}
const nextCorner = (h: number) => h - (h % 3) + (((h % 3) + 1) % 3);
/**
 * Ragged-boundary cleanup at knit scale, one pass. Teeth: triangles with two boundary edges whose
 * tip angle is below 60° and whose tip lies within `toothM` of the opposite edge are removed.
 * Notches: at a boundary vertex whose surface angle exceeds 300° (a gap below 60°) and whose
 * boundary neighbours are within `toothM` and not yet joined by an edge, a triangle closes the
 * gap. Then boundary vertices that are not corners (turning more than `cornerAngleRad` from
 * straight, or touching a crease edge) are smoothed along their closed boundary loop by Taubin
 * steps, each staying within `maxDeviationM` of its position before smoothing.
 */
export function cleanBoundary(
  mesh: TriMesh,
  options: {
    toothM: number;
    maxDeviationM: number;
    cornerAngleRad: number;
    creaseAngleRad: number;
    minCreaseLineM?: number;
    iterations: number;
  }
): BoundaryCleanupResult {
  let current = mesh,
    teethRemoved = 0,
    notchesFilled = 0;
  {
    const count = current.positions.length / 3,
      table = buildEdgeTable(current.indices, count),
      onBoundary = (h: number) => {
        const e = table.edgeOf[h];
        return e >= 0 && edgeCount(table, e) === 1;
      };
    const remove = new Uint8Array(current.indices.length / 3),
      touched = new Uint8Array(count);
    let changed = false;
    for (let t = 0; t < current.indices.length / 3; t++) {
      const boundaryEdges = [0, 1, 2].filter((k) => onBoundary(t * 3 + k));
      if (boundaryEdges.length !== 2) continue;
      // Tip: the vertex shared by both boundary edges is the start of the later one.
      const interior = [0, 1, 2].find((k) => !boundaryEdges.includes(k))!,
        tip = current.indices[t * 3 + ((interior + 2) % 3)],
        a = current.indices[t * 3 + interior],
        b = current.indices[t * 3 + ((interior + 1) % 3)];
      if (touched[tip] || touched[a] || touched[b]) continue;
      const pt = at(current.positions, tip),
        pa = at(current.positions, a),
        pb = at(current.positions, b),
        base = sub(pb, pa),
        height = norm(cross(base, sub(pt, pa))) / (norm(base) || 1);
      if (angleBetween(sub(pa, pt), sub(pb, pt)) >= Math.PI / 3 || height > options.toothM)
        continue;
      remove[t] = 1;
      touched[tip] = touched[a] = touched[b] = 1;
      teethRemoved++;
      changed = true;
    }
    const sums = angleSums(current),
      added: number[] = [],
      // The single outgoing boundary half-edge per vertex; −1 none, −2 several.
      out = new Int32Array(count).fill(-1);
    for (let e = 0; e < table.a.length; e++) {
      if (edgeCount(table, e) !== 1) continue;
      const h = table.halfEdges[table.start[e]],
        v = current.indices[h];
      out[v] = out[v] === -1 ? h : -2;
    }
    for (let e = 0; e < table.a.length; e++) {
      if (edgeCount(table, e) !== 1) continue;
      const h = table.halfEdges[table.start[e]],
        v = current.indices[nextCorner(h)],
        u = current.indices[h];
      if (out[v] < 0 || out[u] === -2) continue;
      const w = current.indices[nextCorner(out[v])];
      if (w === u || touched[u] || touched[v] || touched[w] || sums[v] <= (5 * Math.PI) / 3)
        continue;
      // The closing edge u–w must not exist already (that would make it non-manifold).
      if (findEdge(table, u, w) >= 0) continue;
      if (norm(sub(at(current.positions, u), at(current.positions, w))) > options.toothM) continue;
      // Existing half-edges u → v and v → w; the new triangle (v, u, w) closes the gap.
      added.push(v, u, w);
      touched[u] = touched[v] = touched[w] = 1;
      notchesFilled++;
      changed = true;
    }
    if (changed) {
      const indices: number[] = [];
      for (let t = 0; t < current.indices.length / 3; t++)
        if (!remove[t])
          indices.push(
            current.indices[t * 3],
            current.indices[t * 3 + 1],
            current.indices[t * 3 + 2]
          );
      current = compactMesh({ ...current, indices: [...indices, ...added] }).mesh;
    }
  }
  // Boundary smoothing along closed boundary loops.
  const count = current.positions.length / 3,
    loops = boundaryLoops(current.indices, count).filter((l) => l.closed && l.vertices.length >= 4),
    p = Float64Array.from(current.positions),
    start = Float64Array.from(current.positions),
    sums = angleSums(current),
    creaseDegree = creaseLines(current, options.creaseAngleRad, options.minCreaseLineM ?? 0).degree,
    corner = new Uint8Array(count);
  let corners = 0;
  for (const loop of loops)
    for (const v of loop.vertices)
      if (Math.abs(Math.PI - sums[v]) > options.cornerAngleRad || creaseDegree[v] > 0) {
        corner[v] = 1;
        corners++;
      }
  const limit = options.maxDeviationM;
  for (let i = 0; i < options.iterations; i++)
    for (const factor of [0.5, -0.53])
      for (const loop of loops) {
        const n = loop.vertices.length,
          moved: [number, V3][] = [];
        for (let k = 0; k < n; k++) {
          const v = loop.vertices[k];
          if (corner[v]) continue;
          const u = loop.vertices[(k + n - 1) % n],
            w = loop.vertices[(k + 1) % n],
            q: V3 = [0, 1, 2].map(
              (axis) =>
                p[v * 3 + axis] +
                factor * ((p[u * 3 + axis] + p[w * 3 + axis]) / 2 - p[v * 3 + axis])
            ) as V3,
            d = sub(q, at(start, v)),
            length = norm(d);
          moved.push([
            v,
            length > limit
              ? (d.map((x, axis) => start[v * 3 + axis] + (x * limit) / length) as V3)
              : q,
          ]);
        }
        for (const [v, q] of moved) for (let axis = 0; axis < 3; axis++) p[v * 3 + axis] = q[axis];
      }
  let smoothedVertices = 0,
    maxMoveM = 0;
  for (let v = 0; v < count; v++) {
    const d = Math.hypot(
      p[v * 3] - start[v * 3],
      p[v * 3 + 1] - start[v * 3 + 1],
      p[v * 3 + 2] - start[v * 3 + 2]
    );
    if (d > 0) smoothedVertices++;
    maxMoveM = Math.max(maxMoveM, d);
  }
  return {
    mesh: { ...current, positions: Array.from(p) },
    teethRemoved,
    notchesFilled,
    smoothedVertices,
    maxMoveM,
    corners,
  };
}
export interface FeatureReport {
  /** Edges of kept crease lines. */
  creaseEdges: number;
  creaseLengthM: number;
  /** Crease-angle edges dropped as short or branching fragments (noise). */
  creaseFragmentEdges: number;
  /** Handles (genus) summed over closed or bounded orientable manifold pieces. */
  handles: number;
  /** Pieces whose topology is not a manifold surface, so genus was not computed. */
  unclassifiedPieces: number;
  /** Interior vertices whose surface angle is below 60° and whose edges are all shorter than `smallM`. */
  spikes: number;
}
/** Report-only topology and sharp-feature counts at knit scale. */
export function featureReport(
  mesh: TriMesh,
  options: { creaseAngleRad: number; smallM: number; minCreaseLineM?: number }
): FeatureReport {
  const count = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, count),
    creases = creaseLines(mesh, options.creaseAngleRad, options.minCreaseLineM ?? 0, table),
    { label, components } = triangleComponents(mesh.indices, count),
    loops = boundaryLoops(mesh.indices, count, table);
  // Per piece: V, E, F and boundary loops; manifold pieces only.
  const pieces = components.length,
    vertexSets = Array.from({ length: pieces }, () => new Set<number>()),
    edges = new Int32Array(pieces),
    bad = new Uint8Array(pieces),
    loopsPer = new Int32Array(pieces);
  components.forEach((list, id) => {
    for (const t of list) for (let k = 0; k < 3; k++) vertexSets[id].add(mesh.indices[t * 3 + k]);
  });
  for (let e = 0; e < table.a.length; e++) {
    const h = table.halfEdges[table.start[e]],
      id = label[(h / 3) | 0];
    edges[id]++;
    if (edgeCount(table, e) > 2 || (edgeCount(table, e) === 2 && table.orientation[e] !== 0))
      bad[id] = 1;
  }
  for (const loop of loops) {
    const id = label[(loop.halfEdges[0] / 3) | 0];
    if (!loop.closed) bad[id] = 1;
    loopsPer[id]++;
  }
  let handles = 0,
    unclassifiedPieces = 0;
  for (let id = 0; id < pieces; id++) {
    const chi = vertexSets[id].size - edges[id] + components[id].length,
      genus = (2 - loopsPer[id] - chi) / 2;
    if (bad[id] || !Number.isInteger(genus) || genus < 0) unclassifiedPieces++;
    else handles += genus;
  }
  const sums = angleSums(mesh),
    neighbors = neighborsCsr(mesh.indices, count, table),
    boundary = boundaryFlags(table, count),
    used = new Uint8Array(count);
  for (const v of mesh.indices) used[v] = 1;
  let spikes = 0;
  for (let v = 0; v < count; v++) {
    if (!used[v] || boundary[v] || sums[v] >= Math.PI / 3) continue;
    let small = true;
    for (let s = neighbors.start[v]; s < neighbors.start[v + 1] && small; s++)
      small =
        norm(sub(at(mesh.positions, v), at(mesh.positions, neighbors.items[s]))) < options.smallM;
    if (small) spikes++;
  }
  return {
    creaseEdges: creases.pairs.length / 2,
    creaseLengthM: creases.lengthM,
    creaseFragmentEdges: creases.rawEdges - creases.pairs.length / 2,
    handles,
    unclassifiedPieces,
    spikes,
  };
}

export interface CleanupOptions {
  /** Taubin λ|μ step pairs; 0 skips interior smoothing. */
  iterations: number;
  maxDeviationM: number;
  creaseAngleRad: number;
  /** Shortest crease line kept (see `creaseLines`). */
  minCreaseLineM: number;
  /** Teeth, notches and boundary smoothing. */
  boundary: boolean;
  toothM: number;
  /** Feature report: spikes with all edges shorter than this are counted. */
  smallM: number;
}
export interface CleanupResult {
  mesh: TriMesh;
  smooth: Omit<SmoothResult, 'mesh'>;
  boundary: Omit<BoundaryCleanupResult, 'mesh'> | null;
  /** Report on the stage input (nothing is changed by the report). */
  features: FeatureReport;
}
/**
 * Knit-scale cleanup: feature report on the input, then deviation-bounded Taubin smoothing of
 * the interior, then (optionally) one ragged-boundary pass. Boundary vertices are fixed during
 * interior smoothing, so every vertex moves at most `maxDeviationM` from its input position;
 * boundary teeth and notches change the triangles at the boundary.
 */
export function cleanupMesh(mesh: TriMesh, options: CleanupOptions): CleanupResult {
  const features = featureReport(mesh, {
      creaseAngleRad: options.creaseAngleRad,
      smallM: options.smallM,
      minCreaseLineM: options.minCreaseLineM,
    }),
    smoothed = taubinSmooth(mesh, {
      iterations: options.iterations,
      maxDeviationM: options.maxDeviationM,
      creaseAngleRad: options.creaseAngleRad,
      minCreaseLineM: options.minCreaseLineM,
    }),
    { mesh: afterSmooth, ...smooth } = smoothed;
  if (!options.boundary) return { mesh: afterSmooth, smooth, boundary: null, features };
  const { mesh: out, ...boundary } = cleanBoundary(afterSmooth, {
    toothM: options.toothM,
    maxDeviationM: options.maxDeviationM,
    cornerAngleRad: Math.PI / 6,
    creaseAngleRad: options.creaseAngleRad,
    minCreaseLineM: options.minCreaseLineM,
    iterations: options.iterations,
  });
  return { mesh: out, smooth, boundary, features };
}

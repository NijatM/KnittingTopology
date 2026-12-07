import type { MeshDefects, NearCoincidentVertices, Vec3 } from '../core/types';
import { selfIntersections } from './intersect';
import { buildCsr, countingSort, DisjointSets } from './sort';

/** Degenerate-area threshold: maximum bounding-box extent² × 1e-14. */
export const AREA_RELATIVE_TOLERANCE = 1e-14;
/** Default near-coincident detection distance: maximum bounding-box extent × 1e-5. */
export const NEAR_COINCIDENT_RELATIVE_TOLERANCE = 1e-5;
const MAX_LISTED_PAIRS = 50_000;
const MAX_PROXIMITY_CHECKS = 20_000_000;

export interface MeshBounds {
  min: Vec3;
  max: Vec3;
  extent: Vec3;
  /** Maximum axis extent. */
  size: number;
}
export function meshBounds(positions: ArrayLike<number>): MeshBounds {
  const min: Vec3 = [Infinity, Infinity, Infinity],
    max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], positions[i]);
    max[axis] = Math.max(max[axis], positions[i]);
  }
  const extent = max.map((value, axis) => value - min[axis]) as Vec3;
  return { min, max, extent, size: Math.max(...extent) };
}
export function triangleArea(p: ArrayLike<number>, a: number, b: number, c: number): number {
  const x = p[b * 3] - p[a * 3],
    y = p[b * 3 + 1] - p[a * 3 + 1],
    z = p[b * 3 + 2] - p[a * 3 + 2];
  const u = p[c * 3] - p[a * 3],
    v = p[c * 3 + 1] - p[a * 3 + 1],
    w = p[c * 3 + 2] - p[a * 3 + 2];
  return Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u) / 2;
}
export function isCollapsed(indices: ArrayLike<number>, t: number): boolean {
  const a = indices[t * 3],
    b = indices[t * 3 + 1],
    c = indices[t * 3 + 2];
  return a === b || b === c || c === a;
}

/**
 * Undirected edges of index-distinct triangles, sorted by (a, b) with a < b.
 * Half-edge h = 3t + k runs from corner k to corner k + 1 of triangle t.
 */
export interface EdgeTable {
  a: Uint32Array;
  b: Uint32Array;
  /** Incident half-edges of edge e: `halfEdges[start[e] .. start[e + 1])`, ascending. */
  start: Uint32Array;
  halfEdges: Uint32Array;
  /** Edge of each half-edge; −1 for collapsed triangles. */
  edgeOf: Int32Array;
  /** Sum of +1 (a → b) and −1 (b → a) over incident half-edges. */
  orientation: Int32Array;
}
export function edgeCount(table: EdgeTable, e: number): number {
  return table.start[e + 1] - table.start[e];
}
export function buildEdgeTable(indices: ArrayLike<number>, vertexCount: number): EdgeTable {
  const halfEdgeCount = indices.length,
    lo = new Uint32Array(halfEdgeCount),
    hi = new Uint32Array(halfEdgeCount),
    valid = new Uint32Array(halfEdgeCount);
  let n = 0;
  for (let t = 0; t < halfEdgeCount / 3; t++) {
    if (isCollapsed(indices, t)) continue;
    for (let k = 0; k < 3; k++) {
      const h = t * 3 + k,
        v = indices[h],
        w = indices[t * 3 + ((k + 1) % 3)];
      lo[h] = Math.min(v, w);
      hi[h] = Math.max(v, w);
      valid[n++] = h;
    }
  }
  const sorted = countingSort(countingSort(valid.subarray(0, n), hi, vertexCount), lo, vertexCount);
  const edgeOf = new Int32Array(halfEdgeCount).fill(-1);
  let edges = 0;
  for (let i = 0; i < n; i++) {
    const h = sorted[i];
    if (i && (lo[h] !== lo[sorted[i - 1]] || hi[h] !== hi[sorted[i - 1]])) edges++;
    edgeOf[h] = edges;
  }
  if (n) edges++;
  const a = new Uint32Array(edges),
    b = new Uint32Array(edges),
    start = new Uint32Array(edges + 1),
    orientation = new Int32Array(edges);
  for (let i = 0; i < n; i++) {
    const h = sorted[i],
      e = edgeOf[h];
    a[e] = lo[h];
    b[e] = hi[h];
    start[e + 1] = i + 1;
    orientation[e] += indices[h] === lo[h] ? 1 : -1;
  }
  return { a, b, start, halfEdges: sorted, edgeOf, orientation };
}

export interface MeshAnalysis {
  bounds: MeshBounds;
  areaTolerance: number;
  vertices: number;
  usedVertices: number;
  triangles: number;
  collapsedTriangles: number;
  edges: number;
  components: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  nonManifoldVertices: number;
  inconsistentEdges: number;
  degenerateTriangles: number;
  duplicateTriangles: number;
  isolatedVertices: number;
  euler: number;
  areaM2: number;
  /** Compensated algebraic sum over all raw triangles; eligibility is decided by the caller. */
  signedVolumeM3: number;
  defects: MeshDefects;
}

/** Duplicate unordered index triples after their first occurrence, in triangle order. */
function duplicateTriangles(indices: ArrayLike<number>, vertexCount: number): Uint32Array {
  const triangles = indices.length / 3,
    keys = [new Uint32Array(triangles), new Uint32Array(triangles), new Uint32Array(triangles)];
  let order: Uint32Array = new Uint32Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const x = indices[t * 3],
      y = indices[t * 3 + 1],
      z = indices[t * 3 + 2];
    const lo = Math.min(x, y, z),
      hi = Math.max(x, y, z);
    keys[0][t] = lo;
    keys[1][t] = x + y + z - lo - hi;
    keys[2][t] = hi;
    order[t] = t;
  }
  for (let k = 2; k >= 0; k--) order = countingSort(order, keys[k], vertexCount);
  const duplicates: number[] = [];
  for (let i = 1; i < triangles; i++) {
    const t = order[i],
      s = order[i - 1];
    if (keys[0][t] === keys[0][s] && keys[1][t] === keys[1][s] && keys[2][t] === keys[2][s])
      duplicates.push(t);
  }
  return Uint32Array.from(duplicates).sort();
}

/**
 * A vertex link is manifold when it is one connected cycle or one path. The degree of a
 * neighbour u in the link of v equals the incidence of edge {v, u}, so the check needs only
 * incident-edge counts plus link connectivity through the opposite edges of incident triangles.
 */
export function nonManifoldVertexList(
  indices: ArrayLike<number>,
  vertexCount: number,
  table: EdgeTable
): Uint32Array {
  const edges = table.a.length;
  const vertexEdges = buildCsr(vertexCount, edges * 2, (emit) => {
    for (let e = 0; e < edges; e++) {
      emit(table.a[e], e);
      emit(table.b[e], e);
    }
  });
  const corners = buildCsr(vertexCount, table.halfEdges.length, (emit) => {
    for (let t = 0; t < indices.length / 3; t++)
      if (!isCollapsed(indices, t)) for (let k = 0; k < 3; k++) emit(indices[t * 3 + k], t * 3 + k);
  });
  const slot = new Int32Array(vertexCount),
    parent = new Int32Array(vertexEdges.items.length);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const result: number[] = [];
  for (let v = 0; v < vertexCount; v++) {
    const first = vertexEdges.start[v],
      last = vertexEdges.start[v + 1];
    if (first === last) continue;
    let invalid = false,
      ends = 0;
    for (let i = first; i < last; i++) {
      const e = vertexEdges.items[i],
        incidence = edgeCount(table, e);
      if (incidence === 1) ends++;
      else if (incidence !== 2) invalid = true;
      slot[table.a[e] === v ? table.b[e] : table.a[e]] = i - first;
      parent[i - first] = i - first;
    }
    if (ends !== 0 && ends !== 2) invalid = true;
    let groups = last - first;
    for (let i = corners.start[v]; i < corners.start[v + 1] && !invalid; i++) {
      const h = corners.items[i],
        t = (h / 3) | 0,
        k = h % 3;
      const x = find(slot[indices[t * 3 + ((k + 1) % 3)]]),
        y = find(slot[indices[t * 3 + ((k + 2) % 3)]]);
      if (x !== y) {
        parent[Math.max(x, y)] = Math.min(x, y);
        groups--;
      }
    }
    if (invalid || groups !== 1) result.push(v);
  }
  return Uint32Array.from(result);
}

/**
 * Local incidence, link and geometric measurements over declared indices (mesh inspection v1
 * semantics). Linear-time counting sorts replace string-keyed maps; no global intersection test.
 */
export function analyzeMesh(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  options: { nearCoincidentToleranceM?: number } = {}
): MeshAnalysis {
  const vertexCount = positions.length / 3,
    triangleCount = indices.length / 3,
    bounds = meshBounds(positions),
    areaTolerance = bounds.size ** 2 * AREA_RELATIVE_TOLERANCE;
  const used = new Uint8Array(vertexCount),
    degenerate: number[] = [],
    collapsed: number[] = [];
  let area = 0,
    areaCompensation = 0,
    volume = 0,
    volumeCompensation = 0;
  const p = positions;
  for (let t = 0; t < triangleCount; t++) {
    const a = indices[t * 3],
      b = indices[t * 3 + 1],
      c = indices[t * 3 + 2];
    const triangleAreaValue = triangleArea(p, a, b, c);
    if (triangleAreaValue <= areaTolerance) degenerate.push(t);
    const correctedArea = triangleAreaValue - areaCompensation,
      nextArea = area + correctedArea;
    areaCompensation = nextArea - area - correctedArea;
    area = nextArea;
    const determinant =
      (p[a * 3] * (p[b * 3 + 1] * p[c * 3 + 2] - p[b * 3 + 2] * p[c * 3 + 1]) +
        p[a * 3 + 1] * (p[b * 3 + 2] * p[c * 3] - p[b * 3] * p[c * 3 + 2]) +
        p[a * 3 + 2] * (p[b * 3] * p[c * 3 + 1] - p[b * 3 + 1] * p[c * 3])) /
      6;
    const correctedVolume = determinant - volumeCompensation,
      nextVolume = volume + correctedVolume;
    volumeCompensation = nextVolume - volume - correctedVolume;
    volume = nextVolume;
    used[a] = used[b] = used[c] = 1;
    if (a === b || b === c || c === a) collapsed.push(t);
  }
  const table = buildEdgeTable(indices, vertexCount),
    edges = table.a.length;
  const boundary: number[] = [],
    nonManifold: number[] = [],
    inconsistent: number[] = [];
  for (let e = 0; e < edges; e++) {
    const incidence = edgeCount(table, e);
    if (incidence === 1) boundary.push(table.a[e], table.b[e]);
    if (incidence > 2) nonManifold.push(table.a[e], table.b[e]);
    if (incidence === 2 && table.orientation[e] !== 0) inconsistent.push(table.a[e], table.b[e]);
  }
  const sets = new DisjointSets(vertexCount);
  for (let e = 0; e < edges; e++) sets.union(table.a[e], table.b[e]);
  const label = new Int32Array(vertexCount).fill(-1),
    components: MeshDefects['components'] = [],
    isolated: number[] = [];
  let usedVertices = 0;
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) {
      isolated.push(v);
      continue;
    }
    usedVertices++;
    const root = sets.find(v);
    if (label[root] < 0) {
      label[root] = components.length;
      components.push({ vertices: 0, triangles: 0, areaM2: 0 });
    }
    components[label[root]].vertices++;
  }
  for (let t = 0; t < triangleCount; t++) {
    const component = components[label[sets.find(indices[t * 3])]];
    component.triangles++;
    component.areaM2 += triangleArea(p, indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]);
  }
  const curves = new DisjointSets(vertexCount);
  for (let i = 0; i < boundary.length; i += 2) curves.union(boundary[i], boundary[i + 1]);
  const curveIndex = new Map<number, number>(),
    boundaryCurves: MeshDefects['boundaryCurves'] = [];
  for (let i = 0; i < boundary.length; i += 2) {
    const root = curves.find(boundary[i]);
    let index = curveIndex.get(root);
    if (index === undefined) {
      index = boundaryCurves.length;
      curveIndex.set(root, index);
      boundaryCurves.push({ edges: 0, lengthM: 0 });
    }
    const a = boundary[i] * 3,
      b = boundary[i + 1] * 3;
    boundaryCurves[index].edges++;
    boundaryCurves[index].lengthM += Math.hypot(
      p[a] - p[b],
      p[a + 1] - p[b + 1],
      p[a + 2] - p[b + 2]
    );
  }
  boundaryCurves.sort((x, y) => y.lengthM - x.lengthM || y.edges - x.edges);
  const nonManifoldVertices = nonManifoldVertexList(indices, vertexCount, table),
    duplicates = duplicateTriangles(indices, vertexCount);
  return {
    bounds,
    areaTolerance,
    vertices: vertexCount,
    usedVertices,
    triangles: triangleCount,
    collapsedTriangles: collapsed.length,
    edges,
    components: components.length,
    boundaryEdges: boundary.length / 2,
    nonManifoldEdges: nonManifold.length / 2,
    nonManifoldVertices: nonManifoldVertices.length,
    inconsistentEdges: inconsistent.length / 2,
    degenerateTriangles: degenerate.length,
    duplicateTriangles: duplicates.length,
    isolatedVertices: isolated.length,
    euler: vertexCount - edges + triangleCount - collapsed.length,
    areaM2: area,
    signedVolumeM3: volume,
    defects: {
      boundaryEdges: Uint32Array.from(boundary),
      nonManifoldEdges: Uint32Array.from(nonManifold),
      inconsistentEdges: Uint32Array.from(inconsistent),
      nonManifoldVertices,
      isolatedVertices: Uint32Array.from(isolated),
      degenerateTriangles: Uint32Array.from(degenerate),
      collapsedTriangles: Uint32Array.from(collapsed),
      duplicateTriangles: duplicates,
      boundaryCurves,
      components,
      nearCoincident: nearCoincidentVertices(
        positions,
        used,
        options.nearCoincidentToleranceM ?? bounds.size * NEAR_COINCIDENT_RELATIVE_TOLERANCE
      ),
      selfIntersections: selfIntersections(positions, indices),
    },
  };
}

function cellHash(x: number, y: number, z: number): number {
  const h =
    Math.imul(x | 0, 0x8da6b343) ^
    Math.imul(y | 0, 0xd8163841) ^
    Math.imul(z | 0, 0xcb1ab31f) ^
    Math.imul((x / 0x100000000) | 0, 0x9e3779b1) ^
    Math.imul((y / 0x100000000) | 0, 0x85ebca77) ^
    Math.imul((z / 0x100000000) | 0, 0xc2b2ae3d);
  return (h ^ (h >>> 15)) >>> 0;
}

/**
 * Visit each unordered pair of the listed vertices with Euclidean distance ≤ tolerance, once,
 * as (first, second) in list order. A spatial hash with cell size equal to the tolerance visits
 * only the 27 neighbouring cells; every pair is found once because candidates must lie in the
 * exact probed cell. Returns true when the work bound stopped the search early.
 */
export function forEachClosePair(
  positions: ArrayLike<number>,
  ids: ArrayLike<number>,
  toleranceM: number,
  maxChecks: number,
  visit: (v: number, w: number) => void
): boolean {
  const m = ids.length;
  if (!(toleranceM > 0) || m < 2) return false;
  const bounds = meshBounds(positions),
    cells = new Float64Array(m * 3),
    hashes = new Uint32Array(m);
  let tableSize = 1;
  while (tableSize < m * 2) tableSize *= 2;
  const mask = tableSize - 1;
  for (let i = 0; i < m; i++) {
    for (let axis = 0; axis < 3; axis++)
      cells[i * 3 + axis] = Math.floor(
        (positions[ids[i] * 3 + axis] - bounds.min[axis]) / toleranceM
      );
    hashes[i] = cellHash(cells[i * 3], cells[i * 3 + 1], cells[i * 3 + 2]) & mask;
  }
  const buckets = buildCsr(tableSize, m, (emit) => {
    for (let i = 0; i < m; i++) emit(hashes[i], i);
  });
  const squared = toleranceM * toleranceM;
  let checks = 0;
  for (let i = 0; i < m; i++) {
    const cx = cells[i * 3],
      cy = cells[i * 3 + 1],
      cz = cells[i * 3 + 2],
      pi = ids[i] * 3;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const x = cx + dx,
            y = cy + dy,
            z = cz + dz,
            bucket = cellHash(x, y, z) & mask;
          for (let s = buckets.start[bucket]; s < buckets.start[bucket + 1]; s++) {
            const j = buckets.items[s];
            if (j <= i) continue;
            if (++checks > maxChecks) return true;
            if (cells[j * 3] !== x || cells[j * 3 + 1] !== y || cells[j * 3 + 2] !== z) continue;
            const pj = ids[j] * 3,
              ex = positions[pi] - positions[pj],
              ey = positions[pi + 1] - positions[pj + 1],
              ez = positions[pi + 2] - positions[pj + 2];
            if (ex * ex + ey * ey + ez * ez <= squared) visit(ids[i], ids[j]);
          }
        }
  }
  return false;
}

/**
 * Pairs of distinct included vertices with Euclidean distance ≤ tolerance (see
 * `forEachClosePair`). Work is bounded; when the bound is reached the counts are lower bounds
 * and `truncated` is set. Detection only.
 */
export function nearCoincidentVertices(
  positions: ArrayLike<number>,
  include: Uint8Array | null,
  toleranceM: number,
  maxListedPairs = MAX_LISTED_PAIRS,
  maxChecks = MAX_PROXIMITY_CHECKS
): NearCoincidentVertices {
  const ids: number[] = [];
  for (let v = 0; v < positions.length / 3; v++) if (!include || include[v]) ids.push(v);
  const listed: number[] = [],
    paired = new Uint8Array(positions.length / 3);
  let pairCount = 0;
  const truncated = forEachClosePair(positions, ids, toleranceM, maxChecks, (v, w) => {
    pairCount++;
    paired[v] = paired[w] = 1;
    if (listed.length < maxListedPairs * 2) listed.push(v, w);
  });
  let vertices = 0;
  for (const v of ids) vertices += paired[v];
  return { toleranceM, pairCount, vertices, pairs: Uint32Array.from(listed), truncated };
}

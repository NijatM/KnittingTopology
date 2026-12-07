/**
 * Knitting-oriented repair operations on centered-meter triangle buffers. Each function is pure
 * and deterministic, never invents geometry except where stated (crack splits reuse existing
 * vertices; self-intersection refill adds new ones), and reports what it changed.
 */
import type { GenerationContext } from '../core/types';
import {
  buildEdgeTable,
  edgeCount,
  forEachClosePair,
  isCollapsed,
  meshBounds,
  nonManifoldVertexList,
  triangleArea,
  type EdgeTable,
} from './analysis';
import { buildTriangleBvh } from './bvh';
import { fillHole, type HoleLoop } from './fill';
import { selfIntersections, triangleHitsAny, trianglesIntersect } from './intersect';
import { buildCsr, DisjointSets } from './sort';
import {
  compactMesh,
  keepTriangles,
  manifoldTwins,
  splitFans,
  triangleComponents,
  type TriMesh,
} from './topology';

const MAX_WELD_CHECKS = 50_000_000;
const point = (p: ArrayLike<number>, v: number): [number, number, number] => [
  p[v * 3],
  p[v * 3 + 1],
  p[v * 3 + 2],
];
const distance = (p: ArrayLike<number>, v: number, w: number) =>
  Math.hypot(p[v * 3] - p[w * 3], p[v * 3 + 1] - p[w * 3 + 1], p[v * 3 + 2] - p[w * 3 + 2]);
function checkpoint(context: GenerationContext | undefined, fraction: number, label: string) {
  if (context?.cancelled?.()) throw new DOMException('Mesh stage cancelled.', 'AbortError');
  context?.progress?.(fraction, label);
}
function countCollapsed(indices: ArrayLike<number>): number {
  let n = 0;
  for (let t = 0; t < indices.length / 3; t++) n += isCollapsed(indices, t) ? 1 : 0;
  return n;
}
/** Whether merged vertices disagree on UV; then UVs cannot stay single-valued per position. */
function uvConflict(uvs: number[] | undefined, map: ArrayLike<number>): boolean {
  if (!uvs) return false;
  for (let v = 0; v < map.length; v++) {
    const r = map[v];
    if (r !== v && (uvs[v * 2] !== uvs[r * 2] || uvs[v * 2 + 1] !== uvs[r * 2 + 1])) return true;
  }
  return false;
}
function remap(mesh: TriMesh, map: ArrayLike<number>, dropUvs: boolean): TriMesh {
  return {
    positions: mesh.positions,
    indices: mesh.indices.map((v) => map[v]),
    ...(mesh.uvs && !dropUvs ? { uvs: mesh.uvs } : {}),
  };
}
function usedIds(mesh: TriMesh, filter?: Uint8Array): number[] {
  const used = new Uint8Array(mesh.positions.length / 3);
  for (const v of mesh.indices) used[v] = 1;
  const ids: number[] = [];
  for (let v = 0; v < used.length; v++) if (used[v] && (!filter || filter[v])) ids.push(v);
  return ids;
}

export interface WeldResult {
  mesh: TriMesh;
  merged: number;
  maxMoveM: number;
  collapsedCreated: number;
  uvsDropped: boolean;
  truncated: boolean;
}
/**
 * Merge used vertices closer than the tolerance. Clusters are closed transitively (union–find),
 * so a chain can span more than the tolerance; each cluster keeps the position of its smallest
 * index. Triangles collapsed by merging are kept for the degenerate-cleanup stage.
 */
export function weldVertices(mesh: TriMesh, toleranceM: number): WeldResult {
  const count = mesh.positions.length / 3,
    sets = new DisjointSets(count);
  const truncated = forEachClosePair(
    mesh.positions,
    usedIds(mesh),
    toleranceM,
    MAX_WELD_CHECKS,
    (v, w) => sets.union(v, w)
  );
  const map = new Int32Array(count);
  let merged = 0,
    maxMoveM = 0;
  for (let v = 0; v < count; v++) {
    map[v] = sets.find(v);
    if (map[v] !== v) {
      merged++;
      maxMoveM = Math.max(maxMoveM, distance(mesh.positions, v, map[v]));
    }
  }
  const before = countCollapsed(mesh.indices),
    uvsDropped = uvConflict(mesh.uvs, map),
    welded = compactMesh(remap(mesh, map, uvsDropped)).mesh;
  return {
    mesh: welded,
    merged,
    maxMoveM,
    collapsedCreated: countCollapsed(welded.indices) - before,
    uvsDropped,
    truncated,
  };
}

/** Index of undirected edge {v, w} in a sorted edge table, or −1. */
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
function boundaryHalfEdges(table: EdgeTable): number[] {
  const list: number[] = [];
  for (let e = 0; e < table.a.length; e++)
    if (edgeCount(table, e) === 1) list.push(table.halfEdges[table.start[e]]);
  return list.sort((x, y) => x - y);
}
const nextCorner = (h: number) => h - (h % 3) + (((h % 3) + 1) % 3);
const prevCorner = (h: number) => h - (h % 3) + (((h % 3) + 2) % 3);

export interface SewResult {
  mesh: TriMesh;
  merged: number;
  splitEdges: number;
  boundaryBefore: number;
  boundaryAfter: number;
  uvsDropped: boolean;
}
/**
 * Close cracks between boundary curves within the tolerance: boundary vertices that are not
 * joined by an edge are merged (smaller index kept), and a boundary vertex lying within the
 * tolerance of the interior of another boundary edge splits that edge's triangle (a T-junction
 * repair that reuses the existing vertex). Repeats until nothing changes, at most 8 passes.
 */
export function sewCracks(mesh: TriMesh, toleranceM: number): SewResult {
  let current = mesh,
    merged = 0,
    splitEdges = 0,
    uvsDropped = false;
  const boundaryBefore = boundaryHalfEdges(
    buildEdgeTable(mesh.indices, mesh.positions.length / 3)
  ).length;
  for (let pass = 0; pass < 8; pass++) {
    const count = current.positions.length / 3,
      table = buildEdgeTable(current.indices, count),
      boundary = boundaryHalfEdges(table),
      onBoundary = new Uint8Array(count);
    for (const h of boundary) {
      onBoundary[current.indices[h]] = 1;
      onBoundary[current.indices[nextCorner(h)]] = 1;
    }
    // 1. Boundary vertex pairs.
    const sets = new DisjointSets(count);
    let joined = 0;
    forEachClosePair(
      current.positions,
      usedIds(current, onBoundary),
      toleranceM,
      MAX_WELD_CHECKS,
      (v, w) => {
        if (findEdge(table, v, w) < 0 && sets.union(v, w)) joined++;
      }
    );
    if (joined) {
      const map = new Int32Array(count);
      for (let v = 0; v < count; v++) map[v] = sets.find(v);
      for (let v = 0; v < count; v++) if (map[v] !== v) merged++;
      const conflict = uvConflict(current.uvs, map);
      uvsDropped ||= conflict;
      current = compactMesh(remap(current, map, conflict)).mesh;
      // Merging can collapse triangles that had both vertices on the boundary; drop them.
      current = keepTriangles(current, (t) => !isCollapsed(current.indices, t));
      continue;
    }
    // 2. T-junctions: boundary vertex near the interior of another boundary edge.
    const p = current.positions,
      lengths = boundary.map((h) =>
        distance(p, current.indices[h], current.indices[nextCorner(h)])
      ),
      cell = Math.max(toleranceM, lengths.reduce((s, l) => s + l, 0) / Math.max(1, lengths.length));
    const box = meshBounds(p),
      key = (x: number, y: number, z: number) => `${x},${y},${z}`,
      grid = new Map<string, number[]>();
    boundary.forEach((h, i) => {
      const a = current.indices[h],
        b = current.indices[nextCorner(h)],
        lo = [0, 1, 2].map((k) =>
          Math.floor((Math.min(p[a * 3 + k], p[b * 3 + k]) - toleranceM - box.min[k]) / cell)
        ),
        hi = [0, 1, 2].map((k) =>
          Math.floor((Math.max(p[a * 3 + k], p[b * 3 + k]) + toleranceM - box.min[k]) / cell)
        );
      for (let x = lo[0]; x <= hi[0]; x++)
        for (let y = lo[1]; y <= hi[1]; y++)
          for (let z = lo[2]; z <= hi[2]; z++) {
            const list = grid.get(key(x, y, z));
            if (list) list.push(i);
            else grid.set(key(x, y, z), [i]);
          }
    });
    const usedEdge = new Uint8Array(boundary.length),
      changedTriangle = new Uint8Array(current.indices.length / 3),
      indices = current.indices.slice(),
      appended: number[] = [];
    for (let v = 0; v < count; v++) {
      if (!onBoundary[v]) continue;
      const c = [0, 1, 2].map((k) => Math.floor((p[v * 3 + k] - box.min[k]) / cell));
      let best = -1,
        bestDistance = Infinity;
      for (const i of grid.get(key(c[0], c[1], c[2])) ?? []) {
        if (usedEdge[i]) continue;
        const h = boundary[i],
          a = current.indices[h],
          b = current.indices[nextCorner(h)],
          third = current.indices[prevCorner(h)];
        if (a === v || b === v || third === v || changedTriangle[(h / 3) | 0]) continue;
        const ab = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]),
          av = [0, 1, 2].map((k) => p[v * 3 + k] - p[a * 3 + k]),
          ll = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
        if (!(ll > 0)) continue;
        const s = (ab[0] * av[0] + ab[1] * av[1] + ab[2] * av[2]) / ll;
        if (s <= 0 || s >= 1) continue;
        const d = Math.hypot(av[0] - s * ab[0], av[1] - s * ab[1], av[2] - s * ab[2]);
        if (d > toleranceM || distance(p, v, a) <= toleranceM || distance(p, v, b) <= toleranceM)
          continue;
        if (d < bestDistance || (d === bestDistance && i < best)) {
          bestDistance = d;
          best = i;
        }
      }
      if (best < 0) continue;
      const h = boundary[best],
        t = (h / 3) | 0,
        a = current.indices[h],
        b = current.indices[nextCorner(h)],
        third = current.indices[prevCorner(h)];
      // (a, b, third) → (a, v, third) + (v, b, third), keeping the winding.
      indices[t * 3] = a;
      indices[t * 3 + 1] = v;
      indices[t * 3 + 2] = third;
      appended.push(v, b, third);
      usedEdge[best] = 1;
      changedTriangle[t] = 1;
      splitEdges++;
    }
    if (!appended.length) break;
    current = { ...current, indices: [...indices, ...appended] };
  }
  return {
    mesh: current,
    merged,
    splitEdges,
    boundaryBefore,
    boundaryAfter: boundaryHalfEdges(buildEdgeTable(current.indices, current.positions.length / 3))
      .length,
    uvsDropped,
  };
}

/** Triangles with identical unordered vertex triples after their first occurrence. */
function duplicateFlags(indices: ArrayLike<number>): Uint8Array {
  const seen = new Set<string>(),
    flags = new Uint8Array(indices.length / 3);
  for (let t = 0; t < flags.length; t++) {
    const key = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]]
      .sort((x, y) => x - y)
      .join(',');
    if (seen.has(key)) flags[t] = 1;
    else seen.add(key);
  }
  return flags;
}

export interface CleanResult {
  mesh: TriMesh;
  collapsedRemoved: number;
  duplicatesRemoved: number;
  needlesCollapsed: number;
  capsSplit: number;
  degenerateRemoved: number;
  remainingDegenerate: number;
  droppedVertices: number;
}
/**
 * Remove repeated-index (collapsed) and duplicate triangles, then resolve needles and caps: a
 * triangle whose shortest edge is at most `needleM` collapses that edge (smaller index kept); a
 * remaining degenerate triangle (area ≤ the inspector threshold) is a cap with a vertex on its
 * long edge, so the neighbour across the long edge is split at that vertex and the cap removed,
 * which keeps the surface closed; a cap on a boundary is removed.
 */
export function cleanTriangles(
  mesh: TriMesh,
  needleM: number,
  areaToleranceM2: number
): CleanResult {
  const count = mesh.positions.length / 3;
  let current = mesh;
  const collapsedRemoved = countCollapsed(current.indices);
  current = {
    ...current,
    indices: dropTriangles(current.indices, (t) => isCollapsed(current.indices, t)),
  };
  let dups = duplicateFlags(current.indices),
    duplicatesRemoved = dups.reduce((s, f) => s + f, 0);
  current = { ...current, indices: dropTriangles(current.indices, (t) => dups[t] === 1) };
  let needlesCollapsed = 0,
    capsSplit = 0,
    degenerateRemoved = 0;
  const degenerate = (m: TriMesh, t: number) =>
    !isCollapsed(m.indices, t) &&
    triangleArea(m.positions, m.indices[t * 3], m.indices[t * 3 + 1], m.indices[t * 3 + 2]) <=
      areaToleranceM2;
  for (let pass = 0; pass < 32; pass++) {
    const table = buildEdgeTable(current.indices, count),
      touched = new Uint8Array(count),
      map = Int32Array.from({ length: count }, (_, v) => v),
      remove = new Uint8Array(current.indices.length / 3),
      indices = current.indices.slice(),
      appended: number[] = [];
    let changed = false;
    for (let t = 0; t < current.indices.length / 3; t++) {
      if (isCollapsed(current.indices, t)) continue;
      const corners = [t * 3, t * 3 + 1, t * 3 + 2],
        vs = corners.map((h) => current.indices[h]);
      const lengths = corners.map((h) =>
        distance(current.positions, current.indices[h], current.indices[nextCorner(h)])
      );
      const shortest = lengths.indexOf(Math.min(...lengths)),
        longest = lengths.indexOf(Math.max(...lengths));
      if (lengths[shortest] <= needleM) {
        if (vs.some((v) => touched[v])) continue;
        const v = vs[shortest],
          w = vs[(shortest + 1) % 3];
        map[Math.max(v, w)] = Math.min(v, w);
        vs.forEach((x) => (touched[x] = 1));
        needlesCollapsed++;
        changed = true;
        continue;
      }
      if (!degenerate(current, t) || vs.some((v) => touched[v])) continue;
      const h = corners[longest],
        e = table.edgeOf[h],
        apex = vs[(longest + 2) % 3];
      if (e < 0) continue;
      if (edgeCount(table, e) === 1) {
        remove[t] = 1;
        vs.forEach((x) => (touched[x] = 1));
        degenerateRemoved++;
        changed = true;
        continue;
      }
      if (edgeCount(table, e) !== 2) continue;
      const g =
          table.halfEdges[table.start[e]] === h
            ? table.halfEdges[table.start[e] + 1]
            : table.halfEdges[table.start[e]],
        u = (g / 3) | 0;
      if (current.indices[g] === current.indices[h] || remove[u]) continue;
      const s = current.indices[g],
        f = current.indices[nextCorner(g)],
        y = current.indices[prevCorner(g)];
      if (touched[y] || y === apex) continue;
      // Neighbour (s, f, y) → (s, apex, y) + (apex, f, y); the cap is removed.
      indices[u * 3] = s;
      indices[u * 3 + 1] = apex;
      indices[u * 3 + 2] = y;
      appended.push(apex, f, y);
      remove[t] = 1;
      [...vs, y].forEach((x) => (touched[x] = 1));
      capsSplit++;
      changed = true;
    }
    if (!changed) break;
    const next = [...dropTriangles(indices, (t) => remove[t] === 1), ...appended].map(
      (v) => map[v]
    );
    current = { ...current, indices: dropTriangles(next, (t) => isCollapsed(next, t)) };
  }
  dups = duplicateFlags(current.indices);
  duplicatesRemoved += dups.reduce((s, f) => s + f, 0);
  current = { ...current, indices: dropTriangles(current.indices, (t) => dups[t] === 1) };
  let remainingDegenerate = 0;
  for (let t = 0; t < current.indices.length / 3; t++)
    remainingDegenerate += degenerate(current, t) ? 1 : 0;
  const compacted = compactMesh(current);
  return {
    mesh: compacted.mesh,
    collapsedRemoved,
    duplicatesRemoved,
    needlesCollapsed,
    capsSplit,
    degenerateRemoved,
    remainingDegenerate,
    droppedVertices: compacted.dropped,
  };
}
function dropTriangles(indices: number[], drop: (t: number) => boolean): number[] {
  const out: number[] = [];
  for (let t = 0; t < indices.length / 3; t++)
    if (!drop(t)) out.push(indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]);
  return out;
}

export type SpotStatus = 'cut' | 'left';
/** A non-manifold spot: non-manifold vertices joined by edges with more than two triangles. */
export interface NonManifoldSpot {
  /** Edges with more than two triangles. */
  edges: number;
  /** Non-manifold vertices (including the ends of those edges). */
  vertices: number;
  /** Mean position of the spot's vertices (the input frame; stages report world meters). */
  center: [number, number, number];
  status: SpotStatus;
}
export interface NonManifoldResult {
  mesh: TriMesh;
  nonManifoldEdgesBefore: number;
  nonManifoldVerticesBefore: number;
  addedVertices: number;
  nonManifoldEdgesAfter: number;
  nonManifoldVerticesAfter: number;
  /** Spots in order of their smallest vertex. */
  spots: NonManifoldSpot[];
}
function nonManifoldCounts(mesh: TriMesh): { edges: number; vertices: number } {
  const count = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, count);
  let edges = 0;
  for (let e = 0; e < table.a.length; e++) edges += edgeCount(table, e) > 2 ? 1 : 0;
  return { edges, vertices: nonManifoldVertexList(mesh.indices, count, table).length };
}
/**
 * Cut and stitch: around each edge with more than two triangles, the triangles are sorted by
 * angle about the edge and paired with their angular neighbours, choosing the pairing with the
 * most consistently oriented pairs, then the flattest continuation, then the first offset. Each pair stays stitched; every
 * remaining fan of triangles around a vertex then receives its own vertex copy, which also
 * separates vertices whose triangles meet only at that vertex. Spots are numbered by their
 * smallest vertex; `leave` lists spot numbers to leave unchanged (no pairing, no vertex copies).
 */
export function cutNonManifold(mesh: TriMesh, leave: readonly number[] = []): NonManifoldResult {
  const before = nonManifoldCounts(mesh),
    count = mesh.positions.length / 3,
    table = buildEdgeTable(mesh.indices, count),
    twin = manifoldTwins(mesh.indices, table),
    p = mesh.positions;
  const { spots, spotOf } = nonManifoldSpots(mesh, table),
    leaveSet = new Set(leave),
    left = new Uint8Array(count);
  for (let v = 0; v < count; v++) if (spotOf[v] >= 0 && leaveSet.has(spotOf[v])) left[v] = 1;
  for (let e = 0; e < table.a.length; e++) {
    const c = edgeCount(table, e);
    if (c <= 2 || left[table.a[e]]) continue;
    const a = table.a[e],
      b = table.b[e],
      d = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]),
      dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const halves = Array.from(table.halfEdges.subarray(table.start[e], table.start[e + 1]));
    const radial = (h: number) => {
      const apex = mesh.indices[prevCorner(h)],
        r = [0, 1, 2].map((k) => p[apex * 3 + k] - p[a * 3 + k]),
        s = (r[0] * d[0] + r[1] * d[1] + r[2] * d[2]) / dd;
      return r.map((x, k) => x - s * d[k]);
    };
    const r0 = radial(halves[0]),
      l0 = Math.hypot(r0[0], r0[1], r0[2]) || 1,
      u = r0.map((x) => x / l0),
      dl = Math.sqrt(dd) || 1,
      dn = d.map((x) => x / dl),
      w = [dn[1] * u[2] - dn[2] * u[1], dn[2] * u[0] - dn[0] * u[2], dn[0] * u[1] - dn[1] * u[0]];
    const angle = (h: number) => {
      const r = radial(h),
        x = Math.atan2(
          r[0] * w[0] + r[1] * w[1] + r[2] * w[2],
          r[0] * u[0] + r[1] * u[1] + r[2] * u[2]
        );
      return x < 0 ? x + 2 * Math.PI : x;
    };
    const ordered = halves
        .map((h) => ({ h, angle: angle(h) }))
        .sort((x, y) => x.angle - y.angle || x.h - y.h),
      sorted = ordered.map((x) => x.h);
    // Pairings: most consistently oriented pairs first, then the flattest continuation
    // (forward angular gaps closest to π), then the first offset.
    let bestOffset = 0,
      bestConsistent = -1,
      bestFlatness = -Infinity;
    for (let offset = 0; offset < (c % 2 ? c : 2); offset++) {
      let consistent = 0,
        flatness = 0;
      for (let k = 0; k + 1 < c; k += 2) {
        const i = (offset + k) % c,
          j = (offset + k + 1) % c,
          gap = (ordered[j].angle - ordered[i].angle + 2 * Math.PI) % (2 * Math.PI);
        consistent += mesh.indices[sorted[i]] !== mesh.indices[sorted[j]] ? 1 : 0;
        flatness -= Math.abs(gap - Math.PI);
      }
      if (
        consistent > bestConsistent ||
        (consistent === bestConsistent && flatness > bestFlatness + 1e-9)
      ) {
        bestConsistent = consistent;
        bestFlatness = flatness;
        bestOffset = offset;
      }
    }
    for (let k = 0; k + 1 < c; k += 2) {
      const x = sorted[(bestOffset + k) % c],
        y = sorted[(bestOffset + k + 1) % c];
      twin[x] = y;
      twin[y] = x;
    }
  }
  const anyLeft = spots.some((_, i) => leaveSet.has(i)),
    split = splitFans(mesh, twin, anyLeft ? left.map((x) => 1 - x) : undefined),
    after = nonManifoldCounts(split.mesh);
  return {
    mesh: split.mesh,
    nonManifoldEdgesBefore: before.edges,
    nonManifoldVerticesBefore: before.vertices,
    addedVertices: split.added,
    nonManifoldEdgesAfter: after.edges,
    nonManifoldVerticesAfter: after.vertices,
    spots: spots.map((s, i) => ({ ...s, status: leaveSet.has(i) ? 'left' : 'cut' })),
  };
}
/** Non-manifold vertices grouped through edges with more than two triangles. */
function nonManifoldSpots(
  mesh: TriMesh,
  table: EdgeTable
): { spots: Omit<NonManifoldSpot, 'status'>[]; spotOf: Int32Array } {
  const count = mesh.positions.length / 3,
    marked = new Uint8Array(count),
    sets = new DisjointSets(count);
  for (const v of nonManifoldVertexList(mesh.indices, count, table)) marked[v] = 1;
  for (let e = 0; e < table.a.length; e++) {
    if (edgeCount(table, e) <= 2) continue;
    marked[table.a[e]] = marked[table.b[e]] = 1;
    sets.union(table.a[e], table.b[e]);
  }
  const spotOf = new Int32Array(count).fill(-1),
    byRoot = new Map<number, number>(),
    spots: Omit<NonManifoldSpot, 'status'>[] = [];
  for (let v = 0; v < count; v++) {
    if (!marked[v]) continue;
    const root = sets.find(v);
    let id = byRoot.get(root);
    if (id === undefined) {
      id = spots.length;
      byRoot.set(root, id);
      spots.push({ edges: 0, vertices: 0, center: [0, 0, 0] });
    }
    spotOf[v] = id;
    const s = spots[id];
    s.vertices++;
    for (let k = 0; k < 3; k++) s.center[k] += mesh.positions[v * 3 + k];
  }
  for (const s of spots) for (let k = 0; k < 3; k++) s.center[k] /= s.vertices;
  for (let e = 0; e < table.a.length; e++)
    if (edgeCount(table, e) > 2) spots[spotOf[table.a[e]]].edges++;
  return { spots, spotOf };
}

export interface OrientResult {
  mesh: TriMesh;
  flippedTriangles: number;
  pieces: number;
  closedPieces: number;
  conflictEdges: number;
  addedVertices: number;
}
/**
 * Consistent winding per edge-connected piece by breadth-first propagation across two-sided
 * edges. Edges that still disagree (non-orientable pieces) are cut, and their endpoints split by
 * fan; these conflict edges are found by propagation and are not guaranteed to be a minimal cut.
 * Closed pieces then face outward (positive signed volume); open pieces, and closed pieces with
 * zero volume, keep the winding of the larger area. `flipAll` reverses every triangle afterwards.
 */
export function orientMesh(mesh: TriMesh, flipAll: boolean): OrientResult {
  const count = mesh.positions.length / 3,
    triangles = mesh.indices.length / 3,
    table = buildEdgeTable(mesh.indices, count),
    twin = manifoldTwins(mesh.indices, table),
    flip = new Int8Array(triangles).fill(-1),
    piece = new Int32Array(triangles).fill(-1),
    seeds: number[] = [];
  const same = (h: number, g: number) => (mesh.indices[h] === mesh.indices[g] ? 1 : 0);
  for (let seed = 0; seed < triangles; seed++) {
    if (flip[seed] >= 0 || isCollapsed(mesh.indices, seed)) continue;
    const id = seeds.length;
    seeds.push(seed);
    flip[seed] = 0;
    piece[seed] = id;
    const queue = [seed];
    for (let q = 0; q < queue.length; q++) {
      const t = queue[q];
      for (let k = 0; k < 3; k++) {
        const h = t * 3 + k,
          g = twin[h];
        if (g < 0) continue;
        const u = (g / 3) | 0;
        if (flip[u] >= 0) continue;
        flip[u] = flip[t] ^ same(h, g);
        piece[u] = id;
        queue.push(u);
      }
    }
  }
  let conflictEdges = 0;
  const only = new Uint8Array(count);
  for (let h = 0; h < mesh.indices.length; h++) {
    const g = twin[h];
    if (g < h) continue;
    const t = (h / 3) | 0,
      u = (g / 3) | 0;
    if ((flip[t] ^ flip[u]) === same(h, g)) continue;
    twin[h] = twin[g] = -1;
    only[mesh.indices[h]] = only[mesh.indices[nextCorner(h)]] = 1;
    conflictEdges++;
  }
  const split = conflictEdges ? splitFans(mesh, twin, only) : { mesh, added: 0, splitVertices: 0 },
    indices = split.mesh.indices,
    p = split.mesh.positions;
  const closed = new Uint8Array(seeds.length).fill(1),
    volume = new Float64Array(seeds.length),
    keptArea = new Float64Array(seeds.length),
    flippedArea = new Float64Array(seeds.length);
  for (let h = 0; h < indices.length; h++)
    if (twin[h] < 0 && piece[(h / 3) | 0] >= 0) closed[piece[(h / 3) | 0]] = 0;
  for (let t = 0; t < triangles; t++) {
    const id = piece[t];
    if (id < 0) continue;
    let [a, b, c] = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
    if (flip[t]) [b, c] = [c, b];
    const pa = point(p, a),
      pb = point(p, b),
      pc = point(p, c);
    volume[id] +=
      (pa[0] * (pb[1] * pc[2] - pb[2] * pc[1]) -
        pa[1] * (pb[0] * pc[2] - pb[2] * pc[0]) +
        pa[2] * (pb[0] * pc[1] - pb[1] * pc[0])) /
      6;
    const area = triangleArea(p, a, b, c);
    if (flip[t]) flippedArea[id] += area;
    else keptArea[id] += area;
  }
  const invert = seeds.map((_, id) =>
    closed[id] && volume[id] !== 0 ? volume[id] < 0 : flippedArea[id] > keptArea[id]
  );
  const out = indices.slice();
  let flippedTriangles = 0;
  for (let t = 0; t < triangles; t++) {
    const id = piece[t];
    const reverse = (id >= 0 && (flip[t] === 1) !== invert[id]) !== flipAll;
    if (!reverse) continue;
    [out[t * 3 + 1], out[t * 3 + 2]] = [out[t * 3 + 2], out[t * 3 + 1]];
    flippedTriangles++;
  }
  let closedPieces = 0;
  for (const c of closed) closedPieces += c;
  return {
    mesh: { ...split.mesh, indices: out },
    flippedTriangles,
    pieces: seeds.length,
    closedPieces,
    conflictEdges,
    addedVertices: split.added,
  };
}

export type PieceStatus = 'removed' | 'kept';
export interface PieceReport {
  triangles: number;
  areaM2: number;
  /** Mean vertex position of the piece's triangles (the input frame; stages report world meters). */
  center: [number, number, number];
  /** The largest piece, which always stays. */
  largest: boolean;
  /** Below the area share (removal suggested). */
  small: boolean;
  status: PieceStatus;
}
export interface ComponentsResult {
  mesh: TriMesh;
  removedComponents: number;
  removedTriangles: number;
  removedAreaM2: number;
  keptComponents: number;
  /** Pieces in order of their smallest triangle. */
  pieces: PieceReport[];
}
/**
 * Remove vertex-connected components whose area is below `minFraction` of the total area. The
 * largest component (smallest label on ties) is always kept. Pieces are numbered by their
 * smallest triangle; `remove` and `keep` override the area rule per piece (keep wins).
 */
export function removeSmallComponents(
  mesh: TriMesh,
  minFraction: number,
  choices: { remove?: readonly number[]; keep?: readonly number[] } = {}
): ComponentsResult {
  const { label, components } = triangleComponents(mesh.indices, mesh.positions.length / 3);
  const areas = components.map((list) =>
    list.reduce(
      (s, t) =>
        s +
        triangleArea(
          mesh.positions,
          mesh.indices[t * 3],
          mesh.indices[t * 3 + 1],
          mesh.indices[t * 3 + 2]
        ),
      0
    )
  );
  const total = areas.reduce((s, a) => s + a, 0),
    largest = areas.reduce((best, a, id) => (a > areas[best] ? id : best), 0),
    small = areas.map((a, id) => id !== largest && a < minFraction * total),
    removeSet = new Set(choices.remove ?? []),
    keepSet = new Set(choices.keep ?? []),
    remove = small.map((s, id) => id !== largest && !keepSet.has(id) && (removeSet.has(id) || s));
  let removedTriangles = 0,
    removedAreaM2 = 0,
    removedComponents = 0;
  remove.forEach((r, id) => {
    if (!r) return;
    removedComponents++;
    removedTriangles += components[id].length;
    removedAreaM2 += areas[id];
  });
  return {
    mesh: keepTriangles(mesh, (t) => !remove[label[t]]),
    removedComponents,
    removedTriangles,
    removedAreaM2,
    keptComponents: components.length - removedComponents,
    pieces: components.map((list, id) => {
      const center: [number, number, number] = [0, 0, 0];
      for (const t of list)
        for (let c = 0; c < 3; c++)
          for (let k = 0; k < 3; k++)
            center[k] += mesh.positions[mesh.indices[t * 3 + c] * 3 + k] / (list.length * 3);
      return {
        triangles: list.length,
        areaM2: areas[id],
        center,
        largest: id === largest,
        small: small[id],
        status: remove[id] ? 'removed' : 'kept',
      };
    }),
  };
}

export type RegionStatus = 'repaired' | 'skipped' | 'reverted' | 'unfilled';
export interface RepairRegion {
  triangles: number;
  /** Mean vertex position of the region's triangles (the input frame; stages report world meters). */
  center: [number, number, number];
  status: RegionStatus;
}
export interface SelfIntersectionResult {
  mesh: TriMesh;
  pairsBefore: number;
  pairsAfter: number;
  regions: RepairRegion[];
  newVertices: number;
  uvsDropped: boolean;
  truncated: boolean;
}
/**
 * Delete the triangles of each intersecting region plus `marginRings` vertex rings, fill the
 * closed holes this opens with the Liepa filler, and keep the patch only if it intersects no
 * remaining original triangle nor itself. Regions are numbered by their smallest triangle;
 * `skip` lists region numbers to leave unchanged. Holes touching an existing boundary, a
 * non-manifold or inconsistently wound edge, or longer than the filler bound stay unfilled and
 * the region is restored. Intersections between patches of different regions are only counted
 * by the final re-check.
 */
export function repairSelfIntersections(
  mesh: TriMesh,
  options: { marginRings: number; skip: readonly number[]; context?: GenerationContext }
): SelfIntersectionResult {
  const count = mesh.positions.length / 3,
    triangles = mesh.indices.length / 3,
    bvh = buildTriangleBvh(mesh.positions, mesh.indices);
  checkpoint(options.context, 0.05, 'finding intersections');
  const found = selfIntersections(mesh.positions, mesh.indices, { bvh, maxListed: 2_000_000 });
  if (!found.pairCount)
    return {
      mesh,
      pairsBefore: 0,
      pairsAfter: 0,
      regions: [],
      newVertices: 0,
      uvsDropped: false,
      truncated: found.truncated,
    };
  // Grow by vertex rings, then group into vertex-connected regions.
  const incident = buildCsr(count, mesh.indices.length, (emit) => {
    for (let h = 0; h < mesh.indices.length; h++) emit(mesh.indices[h], (h / 3) | 0);
  });
  const inRegion = new Uint8Array(triangles);
  for (const t of found.triangles) inRegion[t] = 1;
  for (let ring = 0; ring < options.marginRings; ring++) {
    const marked = new Uint8Array(count);
    for (let t = 0; t < triangles; t++)
      if (inRegion[t]) for (let k = 0; k < 3; k++) marked[mesh.indices[t * 3 + k]] = 1;
    for (let v = 0; v < count; v++)
      if (marked[v])
        for (let s = incident.start[v]; s < incident.start[v + 1]; s++)
          inRegion[incident.items[s]] = 1;
  }
  const sets = new DisjointSets(count);
  for (let t = 0; t < triangles; t++)
    if (inRegion[t]) {
      sets.union(mesh.indices[t * 3], mesh.indices[t * 3 + 1]);
      sets.union(mesh.indices[t * 3], mesh.indices[t * 3 + 2]);
    }
  const regionOf = new Int32Array(triangles).fill(-1),
    rootToRegion = new Map<number, number>(),
    members: number[][] = [];
  for (let t = 0; t < triangles; t++) {
    if (!inRegion[t]) continue;
    const root = sets.find(mesh.indices[t * 3]);
    let id = rootToRegion.get(root);
    if (id === undefined) {
      id = members.length;
      rootToRegion.set(root, id);
      members.push([]);
    }
    regionOf[t] = id;
    members[id].push(t);
  }
  const skip = new Set(options.skip),
    table = buildEdgeTable(mesh.indices, count),
    twin = manifoldTwins(mesh.indices, table),
    removed = new Uint8Array(triangles);
  members.forEach((list, id) => {
    if (!skip.has(id)) for (const t of list) removed[t] = 1;
  });
  const positions = mesh.positions.slice(),
    added: number[] = [],
    regions: RepairRegion[] = [];
  members.forEach((list, id) => {
    checkpoint(options.context, 0.1 + (0.7 * id) / members.length, 'refilling regions');
    const center: [number, number, number] = [0, 0, 0];
    for (const t of list)
      for (let k = 0; k < 3; k++)
        for (let axis = 0; axis < 3; axis++)
          center[axis] += mesh.positions[mesh.indices[t * 3 + k] * 3 + axis] / (list.length * 3);
    const region: RepairRegion = { triangles: list.length, center, status: 'skipped' };
    regions.push(region);
    if (skip.has(id)) return;
    const patch = fillRegion(mesh, list, removed, twin, incident);
    const restore = (status: RegionStatus) => {
      region.status = status;
      for (const t of list) removed[t] = 0;
    };
    if (!patch) return restore('unfilled');
    // Patch triangles must not hit kept original triangles or each other.
    const tri = (pts: number[], i: number[], k: number) =>
      [0, 1, 2].map((c) => point(pts, i[k * 3 + c]));
    let hit = false;
    const patchCount = patch.triangles.length / 3;
    for (let k = 0; k < patchCount && !hit; k++) {
      const corners = patch.triangles.slice(k * 3, k * 3 + 3);
      hit = triangleHitsAny(bvh, patch.positionsAll, corners, (u) => removed[u] === 1);
      for (let j = k + 1; j < patchCount && !hit; j++) {
        const other = patch.triangles.slice(j * 3, j * 3 + 3);
        if (corners.some((v) => other.includes(v))) continue;
        hit = trianglesIntersect(
          tri(patch.positionsAll, patch.triangles, k),
          tri(patch.positionsAll, patch.triangles, j)
        );
      }
    }
    if (hit) return restore('reverted');
    // Accept: renumber the patch's new vertices after those already appended.
    const base = positions.length / 3;
    positions.push(...patch.newPositions);
    for (const v of patch.triangles) added.push(v >= count ? base + v - count : v);
    region.status = 'repaired';
  });
  checkpoint(options.context, 0.85, 're-checking intersections');
  const indices: number[] = [];
  for (let t = 0; t < triangles; t++)
    if (!removed[t])
      indices.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
  indices.push(...added);
  const newVertices = positions.length / 3 - count,
    uvsDropped = !!mesh.uvs && newVertices > 0,
    result = compactMesh({
      positions,
      indices,
      ...(mesh.uvs && !uvsDropped ? { uvs: mesh.uvs } : {}),
    }).mesh;
  const after = selfIntersections(result.positions, result.indices, { maxListed: 0 });
  return {
    mesh: result,
    pairsBefore: found.pairCount,
    pairsAfter: after.pairCount,
    regions,
    newVertices,
    uvsDropped,
    truncated: found.truncated || after.truncated,
  };
}

/**
 * Fill the closed loops exposed by deleting one region. New vertices are numbered from the
 * original vertex count in `positionsAll`, which also holds the original positions.
 */
function fillRegion(
  mesh: TriMesh,
  list: number[],
  removed: Uint8Array,
  twin: Int32Array,
  incident: { start: Uint32Array; items: Uint32Array }
): { triangles: number[]; newPositions: number[]; positionsAll: number[] } | null {
  const count = mesh.positions.length / 3,
    exposed = new Map<number, number>(); // start vertex → kept half-edge
  for (const t of list)
    for (let k = 0; k < 3; k++) {
      const h = t * 3 + k,
        g = twin[h];
      if (g < 0) return null;
      if (removed[(g / 3) | 0]) continue;
      if (mesh.indices[g] === mesh.indices[h]) return null;
      const from = mesh.indices[g];
      if (exposed.has(from)) return null;
      exposed.set(from, g);
    }
  const loops: HoleLoop[] = [],
    used = new Set<number>(),
    starts = [...exposed.keys()].sort((x, y) => x - y);
  for (const start of starts) {
    if (used.has(start)) continue;
    const vertices: number[] = [],
      outer: number[] = [];
    let v = start;
    for (;;) {
      const g = exposed.get(v);
      if (g === undefined) return null;
      used.add(v);
      vertices.push(v);
      outer.push(mesh.indices[prevCorner(g)]);
      v = mesh.indices[nextCorner(g)];
      if (v === start) break;
      if (used.has(v)) return null;
    }
    loops.push({ vertices, outer });
  }
  const neighbors = (v: number) => {
    const set = new Set<number>();
    for (let s = incident.start[v]; s < incident.start[v + 1]; s++) {
      const t = incident.items[s];
      if (removed[t]) continue;
      for (let k = 0; k < 3; k++)
        if (mesh.indices[t * 3 + k] !== v) set.add(mesh.indices[t * 3 + k]);
    }
    return [...set].sort((x, y) => x - y);
  };
  const positionsAll = mesh.positions.slice(),
    triangles: number[] = [];
  for (const loop of loops) {
    const filled = fillHole(positionsAll, loop, { neighbors });
    if (!filled) return null;
    positionsAll.push(...filled.positions);
    triangles.push(...filled.triangles);
  }
  return { triangles, newPositions: positionsAll.slice(count * 3), positionsAll };
}

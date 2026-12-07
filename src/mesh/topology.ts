import { buildEdgeTable, edgeCount, isCollapsed, type EdgeTable } from './analysis';
import { DisjointSets } from './sort';

/** Editable triangle buffers in centered meters; UVs are per position when present. */
export interface TriMesh {
  positions: number[];
  indices: number[];
  uvs?: number[];
}

/** Drop vertices no triangle uses and renumber in ascending order. */
export function compactMesh(mesh: TriMesh): { mesh: TriMesh; dropped: number } {
  const count = mesh.positions.length / 3,
    used = new Uint8Array(count);
  for (const v of mesh.indices) used[v] = 1;
  const map = new Int32Array(count).fill(-1),
    positions: number[] = [],
    uvs: number[] | undefined = mesh.uvs ? [] : undefined;
  let next = 0;
  for (let v = 0; v < count; v++) {
    if (!used[v]) continue;
    map[v] = next++;
    positions.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
    uvs?.push(mesh.uvs![v * 2], mesh.uvs![v * 2 + 1]);
  }
  return {
    mesh: { positions, indices: mesh.indices.map((v) => map[v]), ...(uvs ? { uvs } : {}) },
    dropped: count - next,
  };
}

/** Keep only the listed triangles (ascending), then compact. */
export function keepTriangles(mesh: TriMesh, keep: (t: number) => boolean): TriMesh {
  const indices: number[] = [];
  for (let t = 0; t < mesh.indices.length / 3; t++)
    if (keep(t))
      indices.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
  return compactMesh({ ...mesh, indices }).mesh;
}

/**
 * Half-edge pairing: twin[h] is the half-edge on the other side of an edge, or −1 for a
 * boundary, cut or unpaired side. Built here for edges with exactly two incident half-edges.
 */
export function manifoldTwins(indices: ArrayLike<number>, table: EdgeTable): Int32Array {
  const twin = new Int32Array(indices.length).fill(-1);
  for (let e = 0; e < table.a.length; e++) {
    if (edgeCount(table, e) !== 2) continue;
    const h = table.halfEdges[table.start[e]],
      g = table.halfEdges[table.start[e] + 1];
    twin[h] = g;
    twin[g] = h;
  }
  return twin;
}

/**
 * Give every fan of triangles around a vertex its own vertex. Corners of a vertex belong to
 * one fan when connected through paired half-edges (`twin`). The fan holding the smallest
 * corner keeps the vertex; other fans get new vertices, appended in order of their smallest
 * corner, with copied position and UV. Collapsed triangles keep their indices. With `only`,
 * vertices outside the set are never split.
 */
export function splitFans(
  mesh: TriMesh,
  twin: Int32Array,
  only?: Uint8Array
): { mesh: TriMesh; added: number; splitVertices: number } {
  const { indices } = mesh,
    corners = indices.length,
    sets = new DisjointSets(corners);
  for (let h = 0; h < corners; h++) {
    const g = twin[h];
    if (g < h) continue;
    const t = (h / 3) | 0,
      u = (g / 3) | 0,
      a = indices[h],
      b = indices[t * 3 + (((h % 3) + 1) % 3)];
    for (const v of [a, b]) {
      const cu = cornerOf(indices, u, v);
      if (cu >= 0) sets.union(cornerOf(indices, t, v), cu);
    }
  }
  const positions = mesh.positions.slice(),
    uvs = mesh.uvs?.slice(),
    out = indices.slice(),
    keeper = new Int32Array(positions.length / 3).fill(-1),
    assigned = new Map<number, number>();
  let added = 0;
  const split = new Uint8Array(positions.length / 3);
  for (let c = 0; c < corners; c++) {
    const t = (c / 3) | 0;
    if (isCollapsed(indices, t)) continue;
    const v = indices[c];
    if (only && !only[v]) continue;
    const root = sets.find(c);
    if (keeper[v] < 0) keeper[v] = root;
    if (root === keeper[v]) continue;
    let target = assigned.get(root);
    if (target === undefined) {
      target = positions.length / 3;
      positions.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
      uvs?.push(uvs[v * 2], uvs[v * 2 + 1]);
      assigned.set(root, target);
      added++;
      split[v] = 1;
    }
    out[c] = target;
  }
  let splitVertices = 0;
  for (const s of split) splitVertices += s;
  return { mesh: { positions, indices: out, ...(uvs ? { uvs } : {}) }, added, splitVertices };
}
function cornerOf(indices: ArrayLike<number>, t: number, v: number): number {
  for (let k = 0; k < 3; k++) if (indices[t * 3 + k] === v) return t * 3 + k;
  return -1;
}

/** Vertex-connected triangle components labelled by their smallest triangle, in ascending order. */
export function triangleComponents(
  indices: ArrayLike<number>,
  vertexCount: number
): { label: Int32Array; components: number[][] } {
  const sets = new DisjointSets(vertexCount),
    triangles = indices.length / 3;
  for (let t = 0; t < triangles; t++) {
    sets.union(indices[t * 3], indices[t * 3 + 1]);
    sets.union(indices[t * 3], indices[t * 3 + 2]);
  }
  const label = new Int32Array(triangles),
    byRoot = new Map<number, number>(),
    components: number[][] = [];
  for (let t = 0; t < triangles; t++) {
    const root = sets.find(indices[t * 3]);
    let id = byRoot.get(root);
    if (id === undefined) {
      id = components.length;
      byRoot.set(root, id);
      components.push([]);
    }
    label[t] = id;
    components[id].push(t);
  }
  return { label, components };
}

/**
 * Closed boundary loops of half-edges whose edge has exactly one incident half-edge, followed in
 * half-edge direction. At a vertex with several outgoing boundary half-edges the smallest unused
 * one continues the loop; loops that cannot close are returned as open chains with `closed: false`.
 */
export function boundaryLoops(
  indices: ArrayLike<number>,
  vertexCount: number,
  table: EdgeTable = buildEdgeTable(indices, vertexCount)
): { vertices: number[]; halfEdges: number[]; closed: boolean }[] {
  const boundary: number[] = [];
  for (let e = 0; e < table.a.length; e++)
    if (edgeCount(table, e) === 1) boundary.push(table.halfEdges[table.start[e]]);
  boundary.sort((x, y) => x - y);
  const next = (h: number) => indices[h - (h % 3) + (((h % 3) + 1) % 3)];
  const outgoing = new Map<number, number[]>();
  for (const h of boundary) {
    const list = outgoing.get(indices[h]);
    if (list) list.push(h);
    else outgoing.set(indices[h], [h]);
  }
  const used = new Set<number>(),
    loops: { vertices: number[]; halfEdges: number[]; closed: boolean }[] = [];
  for (const start of boundary) {
    if (used.has(start)) continue;
    const halfEdges: number[] = [],
      vertices: number[] = [];
    let h: number | undefined = start,
      closed = false;
    while (h !== undefined && !used.has(h)) {
      used.add(h);
      halfEdges.push(h);
      vertices.push(indices[h]);
      const to = next(h);
      if (to === indices[start]) {
        closed = true;
        break;
      }
      h = outgoing.get(to)?.find((g) => !used.has(g));
    }
    loops.push({ vertices, halfEdges, closed });
  }
  return loops;
}

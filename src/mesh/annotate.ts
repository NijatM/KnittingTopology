/**
 * Export annotations (D15, D32) measured on the exported mesh itself: boundary and cut polylines,
 * crease lines, chart corners and per-triangle chart scale. No repair history is stored per element.
 */
import type { MeshStage } from '../core/types';
import { buildEdgeTable, meshBounds } from './analysis';
import { creaseLines } from './cleanup';
import { boundaryLoops } from './topology';

export const ANNOTATION_METHOD = 'mesh-annotations/v1';
export const DEFAULT_CREASE_ANGLE_DEG = 60;
/** Per-vertex flag bits. */
export const VERTEX_FLAG = { boundary: 1, cut: 2, crease: 4, corner: 8 } as const;
const CORNER_UV_TOLERANCE = 1e-9;
const RECTANGLE: [number, number][] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

export interface AnnotationOptions {
  creaseAngleRad: number;
  /** Crease lines shorter than this are ignored as surface noise (see `creaseLines`). */
  minCreaseLineM: number;
}
export interface MeshAnnotations extends AnnotationOptions {
  /** Vertex polylines; a closed loop repeats its first vertex at the end. */
  boundary: number[][];
  /** Boundary runs that coincide with another boundary run (chart cuts, unwelded seams). */
  cut: number[][];
  crease: number[][];
  /** Vertices at the UV rectangle corners (0,0), (1,0), (1,1), (0,1), in that order. */
  corners: number[];
  flags: Uint8Array;
  /** Chart Jacobian singular values per triangle in meters per UV unit (0 when flipped/degenerate). */
  scaleMin?: Float64Array;
  scaleMax?: Float64Array;
  flippedTriangles: number;
}

/** Crease angle of the latest enabled cleanup or remesh stage up to `through`, else 60°; minimum crease
 * line 2 × knit scale, else 2 × 1% of the bounding-box diagonal (as the remesh stage). */
export function annotationOptions(
  positions: ArrayLike<number>,
  stages: readonly MeshStage[],
  through: number,
  knitScaleM?: number
): AnnotationOptions {
  let degrees = DEFAULT_CREASE_ANGLE_DEG;
  for (let i = 0; i <= through && i < stages.length; i++) {
    const s = stages[i];
    if (s.enabled && (s.kind === 'cleanup' || s.kind === 'remesh'))
      degrees = s.params.creaseAngle as number;
  }
  const length = knitScaleM ?? Math.hypot(...meshBounds(positions).extent) / 100;
  return { creaseAngleRad: (degrees * Math.PI) / 180, minCreaseLineM: 2 * length };
}

const key = (p: ArrayLike<number>, a: number, b: number) =>
  `${p[a * 3]},${p[a * 3 + 1]},${p[a * 3 + 2]}|${p[b * 3]},${p[b * 3 + 1]},${p[b * 3 + 2]}`;

/** Split a closed or open run of half-edges into maximal polylines of one type. */
function runs(vertices: number[], ends: number[], types: boolean[], closed: boolean) {
  const out: { cut: boolean; line: number[] }[] = [],
    k = types.length;
  if (closed && types.every((t) => t === types[0]))
    return [{ cut: types[0], line: [...vertices, vertices[0]] }];
  let first = 0;
  if (closed) while (types[first] === types[(first - 1 + k) % k]) first++;
  let current: { cut: boolean; line: number[] } | null = null;
  for (let s = 0; s < k; s++) {
    const i = (first + s) % k;
    if (!current || current.cut !== types[i]) {
      current = { cut: types[i], line: [vertices[i]] };
      out.push(current);
    }
    current.line.push(ends[i]);
  }
  return out;
}

export function meshAnnotations(
  mesh: { positions: number[]; indices: number[]; uvs?: number[] },
  options: AnnotationOptions
): MeshAnnotations {
  const p = mesh.positions,
    n = p.length / 3,
    table = buildEdgeTable(mesh.indices, n),
    flags = new Uint8Array(n),
    loops = boundaryLoops(mesh.indices, n, table),
    next = (h: number) => mesh.indices[h - (h % 3) + (((h % 3) + 1) % 3)];
  // Boundary half-edges by exact endpoint positions: a reversed twin marks a cut copy.
  const edges = new Map<string, number>();
  for (const loop of loops)
    for (const h of loop.halfEdges) edges.set(key(p, mesh.indices[h], next(h)), mesh.indices[h]);
  const boundary: number[][] = [],
    cut: number[][] = [];
  for (const loop of loops) {
    const ends = loop.halfEdges.map(next),
      types = loop.halfEdges.map((h, i) => {
        const twin = edges.get(key(p, ends[i], mesh.indices[h]));
        return twin !== undefined && twin !== ends[i];
      });
    for (const run of runs(loop.vertices, ends, types, loop.closed)) {
      (run.cut ? cut : boundary).push(run.line);
      for (const v of run.line)
        flags[v] |= run.cut ? VERTEX_FLAG.boundary | VERTEX_FLAG.cut : VERTEX_FLAG.boundary;
    }
  }
  // Crease lines chained into polylines between ends and junctions.
  const lines = creaseLines(mesh, options.creaseAngleRad, options.minCreaseLineM, table),
    pairs = lines.pairs,
    incident = new Map<number, number[]>(),
    used = new Uint8Array(pairs.length / 2),
    crease: number[][] = [];
  for (let i = 0; i < pairs.length / 2; i++)
    for (const v of [pairs[i * 2], pairs[i * 2 + 1]]) {
      flags[v] |= VERTEX_FLAG.crease;
      const list = incident.get(v);
      if (list) list.push(i);
      else incident.set(v, [i]);
    }
  const walk = (start: number, edge: number) => {
    const line = [start];
    let v = start,
      e = edge;
    for (;;) {
      used[e] = 1;
      v = pairs[e * 2] === v ? pairs[e * 2 + 1] : pairs[e * 2];
      line.push(v);
      const list = incident.get(v)!;
      if (list.length !== 2 || v === start) break;
      const following = list[0] === e ? list[1] : list[0];
      if (used[following]) break;
      e = following;
    }
    crease.push(line);
  };
  for (const [v, list] of [...incident].sort((a, b) => a[0] - b[0]))
    if (list.length !== 2) for (const e of list) if (!used[e]) walk(v, e);
  for (let e = 0; e < used.length; e++) if (!used[e]) walk(pairs[e * 2], e);
  // Chart corners and per-triangle Jacobian singular values (as the chart check measures them).
  const corners: number[] = [];
  let scaleMin: Float64Array | undefined,
    scaleMax: Float64Array | undefined,
    flippedTriangles = 0;
  const uv = mesh.uvs;
  if (uv) {
    for (const [cu, cv] of RECTANGLE)
      for (let v = 0; v < n; v++)
        if (
          flags[v] & VERTEX_FLAG.boundary &&
          Math.abs(uv[v * 2] - cu) <= CORNER_UV_TOLERANCE &&
          Math.abs(uv[v * 2 + 1] - cv) <= CORNER_UV_TOLERANCE
        ) {
          corners.push(v);
          flags[v] |= VERTEX_FLAG.corner;
        }
    const T = mesh.indices.length / 3;
    scaleMin = new Float64Array(T);
    scaleMax = new Float64Array(T);
    for (let t = 0; t < T; t++) {
      const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t * 3 + k]);
      const u1 = uv[b * 2] - uv[a * 2],
        v1 = uv[b * 2 + 1] - uv[a * 2 + 1],
        u2 = uv[c * 2] - uv[a * 2],
        v2 = uv[c * 2 + 1] - uv[a * 2 + 1],
        det = u1 * v2 - u2 * v1;
      if (!(det > 0)) {
        flippedTriangles++;
        continue;
      }
      const ab = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]),
        ac = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]),
        du = ab.map((x, k) => (x * v2 - ac[k] * v1) / det),
        dv = ac.map((x, k) => (x * u1 - ab[k] * u2) / det),
        aa = du[0] ** 2 + du[1] ** 2 + du[2] ** 2,
        bb = du[0] * dv[0] + du[1] * dv[1] + du[2] * dv[2],
        cc = dv[0] ** 2 + dv[1] ** 2 + dv[2] ** 2,
        high = Math.sqrt((aa + cc + Math.hypot(aa - cc, 2 * bb)) / 2),
        area = Math.sqrt(Math.max(0, aa * cc - bb * bb));
      if (!(high > 0) || !(area > 0)) {
        flippedTriangles++;
        continue;
      }
      scaleMax[t] = high;
      scaleMin[t] = area / high;
    }
  }
  return {
    ...options,
    boundary,
    cut,
    crease,
    corners,
    flags,
    ...(scaleMin ? { scaleMin, scaleMax } : {}),
    flippedTriangles,
  };
}

import { buildEdgeTable } from './analysis';
import { fillHole, MAX_FILL_LOOP } from './fill';
import { selfIntersections } from './intersect';
import { boundaryLoops, type TriMesh } from './topology';

/**
 * Hole classification and filling for knitting: every closed boundary loop is measured; loops
 * whose diameter is below `multiplier × knit scale` are suggested for filling, the rest are kept as
 * openings. The user overrides individual loops by number (fill or keep). Filling uses the Liepa (2003)
 * filler; a patch that would intersect the surface or another patch is not applied.
 */
export type HoleStatus = 'filled' | 'kept' | 'too-long' | 'not-simple' | 'intersecting';
export interface HoleReport {
  vertices: number;
  perimeterM: number;
  /**
   * Largest distance between two loop vertices; for loops longer than the exact-search limit it is
   * the loop's bounding-box diagonal, an upper bound (`diameterIsBound`).
   */
  diameterM: number;
  diameterIsBound: boolean;
  /** Mean loop vertex position (the input frame; stages report world meters). */
  center: [number, number, number];
  /** Suggested by the size rule (false without a knit scale). */
  suggested: boolean;
  /** The decision: the user's override (keep wins over fill), else the suggestion. */
  fill: boolean;
  status: HoleStatus;
}
export interface HolesResult {
  mesh: TriMesh;
  holes: HoleReport[];
  newVertices: number;
  newTriangles: number;
  uvsDropped: boolean;
  /** The patch intersection check reached its work bound; accepted patches are partly unchecked. */
  checkTruncated: boolean;
}

const EXACT_DIAMETER_LIMIT = 4000;

function loopMeasures(positions: ArrayLike<number>, loop: readonly number[]) {
  const n = loop.length,
    p = (v: number, k: number) => positions[v * 3 + k];
  let perimeter = 0;
  const center: [number, number, number] = [0, 0, 0],
    lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const a = loop[i],
      b = loop[(i + 1) % n];
    perimeter += Math.hypot(p(a, 0) - p(b, 0), p(a, 1) - p(b, 1), p(a, 2) - p(b, 2));
    for (let k = 0; k < 3; k++) {
      center[k] += p(a, k) / n;
      lo[k] = Math.min(lo[k], p(a, k));
      hi[k] = Math.max(hi[k], p(a, k));
    }
  }
  let diameter = 0;
  const bound = n > EXACT_DIAMETER_LIMIT;
  if (bound) diameter = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  else
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const a = loop[i],
          b = loop[j];
        diameter = Math.max(
          diameter,
          Math.hypot(p(a, 0) - p(b, 0), p(a, 1) - p(b, 1), p(a, 2) - p(b, 2))
        );
      }
  return { perimeter, diameter, bound, center };
}

/**
 * Classify and fill boundary loops. Loop numbers follow `boundaryLoops` order of the input, so they
 * can change when the input changes. Without a knit scale nothing is suggested; loops listed in
 * `fill` are still filled on request.
 */
export function fillHoles(
  mesh: TriMesh,
  options: {
    knitScaleM?: number;
    multiplier: number;
    fill: readonly number[];
    keep: readonly number[];
  }
): HolesResult {
  const n = mesh.positions.length / 3,
    T0 = mesh.indices.length / 3,
    table = buildEdgeTable(mesh.indices, n),
    loops = boundaryLoops(mesh.indices, n, table),
    forceFill = new Set(options.fill),
    forceKeep = new Set(options.keep),
    limit =
      options.knitScaleM !== undefined && options.knitScaleM > 0
        ? options.multiplier * options.knitScaleM
        : undefined;
  // Vertices that occur more than once across all loops (pinched or touching loops).
  const occurrences = new Uint32Array(n);
  for (const loop of loops) for (const v of loop.vertices) occurrences[v]++;
  // Vertex → triangles, for the outer one-ring used by refinement and fairing.
  let incident: { start: Uint32Array; items: Uint32Array } | null = null;
  const ring = (v: number): number[] => {
    if (!incident) {
      const start = new Uint32Array(n + 1);
      for (let i = 0; i < mesh.indices.length; i++) start[mesh.indices[i] + 1]++;
      for (let v2 = 0; v2 < n; v2++) start[v2 + 1] += start[v2];
      const items = new Uint32Array(mesh.indices.length),
        fillAt = start.slice(0, n);
      for (let i = 0; i < mesh.indices.length; i++) items[fillAt[mesh.indices[i]]++] = (i / 3) | 0;
      incident = { start, items };
    }
    const set = new Set<number>();
    for (let s = incident.start[v]; s < incident.start[v + 1]; s++) {
      const t = incident.items[s];
      for (let k = 0; k < 3; k++)
        if (mesh.indices[t * 3 + k] !== v) set.add(mesh.indices[t * 3 + k]);
    }
    return [...set].sort((x, y) => x - y);
  };

  const holes: HoleReport[] = [],
    positionsAll = Array.from(mesh.positions),
    patches: { hole: number; triangles: number[]; first: number; count: number }[] = [];
  loops.forEach((loop, index) => {
    const m = loopMeasures(mesh.positions, loop.vertices),
      suggested = limit !== undefined && !m.bound && m.diameter < limit,
      fill = forceKeep.has(index) ? false : forceFill.has(index) || suggested;
    const report: HoleReport = {
      vertices: loop.vertices.length,
      perimeterM: m.perimeter,
      diameterM: m.diameter,
      diameterIsBound: m.bound,
      center: m.center,
      suggested,
      fill,
      status: 'kept',
    };
    holes.push(report);
    if (!fill) return;
    if (!loop.closed || loop.vertices.some((v) => occurrences[v] > 1))
      return void (report.status = 'not-simple');
    if (loop.vertices.length > MAX_FILL_LOOP) return void (report.status = 'too-long');
    const outer = loop.halfEdges.map((h) => mesh.indices[h - (h % 3) + (((h % 3) + 2) % 3)]);
    const first = positionsAll.length / 3,
      filled = fillHole(positionsAll, { vertices: loop.vertices, outer }, { neighbors: ring });
    if (!filled) return void (report.status = 'not-simple');
    positionsAll.push(...filled.positions);
    patches.push({
      hole: index,
      triangles: filled.triangles,
      first,
      count: filled.positions.length / 3,
    });
    report.status = 'filled';
  });

  // A patch triangle may not cross the surface or another patch (pairs sharing a vertex untested).
  let checkTruncated = false;
  if (patches.length) {
    const candidate = [...Array.from(mesh.indices), ...patches.flatMap((p) => p.triangles)],
      owner: number[] = patches.flatMap((p) =>
        p.triangles.filter((_, i) => i % 3 === 0).map(() => p.hole)
      ),
      found = selfIntersections(positionsAll, candidate, {
        include: (t) => t >= T0,
        maxListed: 1_000_000,
      });
    for (const t of found.triangles) if (t >= T0) holes[owner[t - T0]].status = 'intersecting';
    checkTruncated = found.truncated;
  }

  // Keep accepted patches; renumber their new vertices densely after the input vertices.
  const positions = Array.from(mesh.positions),
    indices = Array.from(mesh.indices);
  let newTriangles = 0;
  for (const p of patches) {
    if (holes[p.hole].status !== 'filled') continue;
    const offset = positions.length / 3 - p.first;
    positions.push(...positionsAll.slice(p.first * 3, (p.first + p.count) * 3));
    for (const v of p.triangles) indices.push(v >= n ? v + offset : v);
    newTriangles += p.triangles.length / 3;
  }
  const newVertices = positions.length / 3 - n,
    uvsDropped = !!mesh.uvs && newTriangles > 0;
  return {
    mesh: {
      positions,
      indices,
      ...(mesh.uvs && !uvsDropped ? { uvs: Array.from(mesh.uvs) } : {}),
    },
    holes,
    newVertices,
    newTriangles,
    uvsDropped,
    checkTruncated,
  };
}

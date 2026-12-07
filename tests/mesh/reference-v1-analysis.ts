// Frozen copy of the v1 analysis (src/import/mesh.ts before the typed-array core), kept only
// as a regression oracle for the scalable implementation. Do not import from application code.
import type { Diagnostic, ImportedMeshData, ImportedMeshReport, Vec3 } from '../../src/core/types';

const AREA_RELATIVE_TOLERANCE = 1e-14;
function bounds(positions: readonly number[]) {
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
function triangleArea(p: readonly number[], a: number, b: number, c: number): number {
  const x = p[b * 3] - p[a * 3],
    y = p[b * 3 + 1] - p[a * 3 + 1],
    z = p[b * 3 + 2] - p[a * 3 + 2];
  const u = p[c * 3] - p[a * 3],
    v = p[c * 3 + 1] - p[a * 3 + 1],
    w = p[c * 3 + 2] - p[a * 3 + 2];
  return Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u) / 2;
}

/** Local incidence/link and geometric measurements; no global intersection or physical certificate. */
export function referenceAnalyzeV1(mesh: ImportedMeshData): ImportedMeshReport {
  const p = mesh.positions,
    indices = mesh.indices,
    vertexCount = p.length / 3;
  const box = bounds(p),
    areaTolerance = box.size ** 2 * AREA_RELATIVE_TOLERANCE;
  const parent = Array.from({ length: vertexCount }, (_, i) => i),
    used = new Set<number>();
  function find(a: number): number {
    let root = a;
    while (parent[root] !== root) root = parent[root];
    while (parent[a] !== a) {
      const next = parent[a];
      parent[a] = root;
      a = next;
    }
    return root;
  }
  function union(a: number, b: number): void {
    const x = find(a),
      y = find(b);
    if (x !== y) parent[x] = y;
  }
  const edges = new Map<string, { count: number; orientation: number }>();
  const links = new Map<number, [number, number][]>(),
    faces = new Set<string>();
  let area = 0,
    areaCompensation = 0,
    volume = 0,
    volumeCompensation = 0,
    degenerates = 0,
    duplicates = 0,
    collapsed = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2],
      triangle = [a, b, c];
    const triangleKey = [...triangle].sort((x, y) => x - y).join(',');
    if (faces.has(triangleKey)) duplicates++;
    else faces.add(triangleKey);
    const triangleAreaValue = triangleArea(p, a, b, c);
    if (triangleAreaValue <= areaTolerance) degenerates++;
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
    for (const vertex of triangle) used.add(vertex);
    if (a === b || b === c || c === a) {
      collapsed++;
      continue;
    }
    for (let corner = 0; corner < 3; corner++) {
      const v = triangle[corner],
        next = triangle[(corner + 1) % 3],
        other = triangle[(corner + 2) % 3];
      union(v, next);
      const link = links.get(v) ?? [];
      link.push([next, other]);
      links.set(v, link);
      const key = v < next ? `${v},${next}` : `${next},${v}`;
      const edge = edges.get(key) ?? { count: 0, orientation: 0 };
      edge.count++;
      edge.orientation += v < next ? 1 : v > next ? -1 : 0;
      edges.set(key, edge);
    }
  }
  let boundaryEdges = 0,
    nonManifoldEdges = 0,
    inconsistentEdges = 0;
  for (const edge of edges.values()) {
    if (edge.count === 1) boundaryEdges++;
    if (edge.count > 2) nonManifoldEdges++;
    if (edge.count === 2 && edge.orientation !== 0) inconsistentEdges++;
  }
  let nonManifoldVertices = 0;
  for (const [vertex, linkEdges] of links) {
    const adjacency = new Map<number, number[]>();
    let invalid = false;
    for (const [a, b] of linkEdges) {
      if (a === b || a === vertex || b === vertex) invalid = true;
      const aa = adjacency.get(a) ?? [];
      aa.push(b);
      adjacency.set(a, aa);
      const bb = adjacency.get(b) ?? [];
      bb.push(a);
      adjacency.set(b, bb);
    }
    let ends = 0;
    for (const neighbors of adjacency.values()) {
      if (neighbors.length === 1) ends++;
      else if (neighbors.length !== 2) invalid = true;
    }
    if (ends !== 0 && ends !== 2) invalid = true;
    const visited = new Set<number>(),
      pending = adjacency.size ? [adjacency.keys().next().value!] : [];
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const n of adjacency.get(current) ?? []) if (!visited.has(n)) pending.push(n);
    }
    if (visited.size !== adjacency.size) invalid = true;
    if (invalid) nonManifoldVertices++;
  }
  const components = new Set([...used].map(find)).size,
    isolatedVertices = vertexCount - used.size;
  const volumeEligible =
    boundaryEdges === 0 &&
    nonManifoldEdges === 0 &&
    nonManifoldVertices === 0 &&
    inconsistentEdges === 0 &&
    collapsed === 0 &&
    degenerates === 0 &&
    duplicates === 0;
  const diagnostics: Diagnostic[] = [];
  function diagnostic(
    id: string,
    label: string,
    value: number,
    message: string,
    method: string,
    severity: Diagnostic['severity'] = value ? 'warning' : 'info'
  ): void {
    diagnostics.push({ id: `mesh-${id}`, severity, label, value, message, method });
  }
  diagnostic(
    'boundary',
    'Boundary edges',
    boundaryEdges,
    'Edges incident to exactly one index-distinct triangle; collapsed triangles are excluded. An open surface is accepted for inspection.',
    'Undirected nonloop indexed-edge incidence count = 1; repeated-index triangles excluded.'
  );
  diagnostic(
    'nonmanifold-edges',
    'Non-manifold edge incidence',
    nonManifoldEdges,
    'Edges incident to more than two index-distinct triangles; no geometry is repaired.',
    'Undirected nonloop indexed-edge incidence count > 2; repeated-index triangles excluded.'
  );
  diagnostic(
    'nonmanifold-vertices',
    'Non-manifold vertex links',
    nonManifoldVertices,
    'Vertices with incidence triangles whose link is not one connected cycle or path. Vertices used only by collapsed triangles have no tested link.',
    'Link multigraph of index-distinct triangles: connectivity, no loops, every degree 2 (cycle), or exactly two degree-1 ends (path).'
  );
  diagnostic(
    'orientation',
    'Inconsistent shared-edge orientation',
    inconsistentEdges,
    'Two incident triangles traverse their common edge in the same direction.',
    'Directed edge signs on edges with incidence exactly 2; repeated-index triangles excluded.'
  );
  diagnostic(
    'degenerate',
    'Degenerate triangles',
    degenerates,
    'All triangles at or below the area threshold, including collapsed triangles. Collinear index-distinct triangles remain in incidence; collapsed triangles do not.',
    'Cross-product area <= maximum bounding-box extent² × 1e-14. Extent includes every declared vertex, including unused vertices.'
  );
  diagnostics[diagnostics.length - 1].tolerance = areaTolerance;
  diagnostics[diagnostics.length - 1].units = 'triangles';
  diagnostics[diagnostics.length - 1].toleranceUnits = 'm²';
  diagnostic(
    'collapsed',
    'Collapsed repeated-index triangles',
    collapsed,
    'Triangles with fewer than three distinct vertex indices are preserved in raw counts but excluded from edge/link/orientation incidence and connectivity edges.',
    'Count raw triangles with fewer than three distinct vertex indices; used raw vertices remain in the used-vertex component count.'
  );
  diagnostics[diagnostics.length - 1].units = 'triangles';
  diagnostic(
    'duplicates',
    'Duplicate indexed triangles',
    duplicates,
    'Repeated unordered vertex triples after the first occurrence, irrespective of winding.',
    'Canonical sorted index triple; geometric coincidence across distinct indices is not detected.'
  );
  diagnostic(
    'isolated',
    'Isolated declared vertices',
    isolatedVertices,
    'Declared vertices unused by any triangle; retained without welding or removal.',
    'Declared vertex count minus number of indices used.'
  );
  diagnostic(
    'components',
    'Connected used-vertex components',
    components,
    'Raw used vertices connected by index-distinct triangle edges; vertices used only by collapsed triangles may form singleton components. Unused vertices are counted separately.',
    'Union-find on noncollapsed triangle edges; components among all raw used vertex identities.',
    components > 1 ? 'warning' : 'info'
  );
  diagnostics.push({
    id: 'mesh-scope',
    severity: 'info',
    label: 'Local mesh inspection scope',
    message:
      'No global self-intersection, geometric overlap, orientability repair, enclosed-solid, material, or structural validity certificate is provided. Source notes are informational metadata.',
    method:
      'Mesh inspection v1; index incidence and vertex-link checks exclude repeated-index collapsed triangles. Area sums all raw triangles. Euler = all declared V − unique nonloop incidence E + index-distinct incidence F; includes unused vertices and collinear index-distinct triangles.',
  });
  diagnostics.push({
    id: 'mesh-volume',
    severity: 'info',
    label: 'Signed oriented volume',
    ...(volumeEligible ? { value: volume, units: 'm³' } : {}),
    message: volumeEligible
      ? 'Algebraic signed volume passes the listed local eligibility checks; intersections/overlap are not tested and disconnected shells may cancel.'
      : 'Unavailable: requires no boundary, incidence/link defects, orientation inconsistencies, duplicates, collapsed triangles, or degenerate triangles.',
    method:
      'Compensated sum of centered origin-tetrahedron determinants / 6. This is not a global intersection or enclosed-solid certificate.',
  });
  return {
    statistics: {
      vertices: vertexCount,
      usedVertices: used.size,
      triangles: indices.length / 3,
      incidenceTriangles: indices.length / 3 - collapsed,
      collapsedTriangles: collapsed,
      edges: edges.size,
      components,
      boundaryEdges,
      nonManifoldEdges,
      nonManifoldVertices,
      inconsistentEdges,
      degenerateTriangles: degenerates,
      duplicateTriangles: duplicates,
      isolatedVertices,
      euler: vertexCount - edges.size + indices.length / 3 - collapsed,
      areaM2: area,
      boundsMin: box.min,
      boundsMax: box.max,
      extent: box.extent,
      signedVolumeM3: volumeEligible ? volume : null,
    },
    diagnostics,
  };
}

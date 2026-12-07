import type {
  Diagnostic,
  GenerationContext,
  ImportedMeshData,
  ImportedMeshReport,
  ImportLogEntry,
  MeshUnit,
  Vec3,
} from '../core/types';
import {
  analyzeMesh,
  AREA_RELATIVE_TOLERANCE,
  meshBounds,
  NEAR_COINCIDENT_RELATIVE_TOLERANCE,
  triangleArea,
} from '../mesh/analysis';
import { ImportLog, validImportLog } from './import-log';
import { checkpoint, fail, MAX_IMPORT_BYTES } from './parse-common';
import {
  IGNORED_OBJ_STATEMENTS,
  LEGACY_OBJ_NOTE,
  OBJ_NOTES,
  parseObj,
  UV_AVAILABLE_NOTE,
  UV_UNAVAILABLE_NOTE,
} from './parse-obj';
import { parsePly, PLY_NOTES } from './parse-ply';
import { parseStl, STL_NOTES } from './parse-stl';

export {
  MAX_IMPORT_BYTES,
  MAX_RAW_TRIANGLES,
  MAX_RAW_VERTICES,
  MAX_TRIANGULATION_WORK,
} from './parse-common';
/** Working limits for stored meshes (stage root and current result). */
export const MAX_IMPORTED_VERTICES = 200_000;
export const MAX_IMPORTED_TRIANGLES = 200_000;
export const MESH_UNIT_SCALE: Readonly<Record<MeshUnit, number>> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  in: 0.0254,
};
export type MeshFileFormat = 'obj' | 'stl' | 'ply';
const MAX_SOURCE_COORDINATE_METERS = 1e9;
const HIGH_OFFSET_NOTE =
  'Large source offset relative to mesh extent limits positional precision in the parsed coordinates; centering cannot recover lost source precision.';
const INDEXING = {
  obj: 'obj-indices',
  'stl-ascii': 'stl-exact-weld',
  'stl-binary': 'stl-exact-weld',
  'ply-ascii': 'ply-indices',
  'ply-binary': 'ply-indices',
} as const;
function allowedSourceNote(note: string, format: ImportedMeshData['source']['format']): boolean {
  if (note === HIGH_OFFSET_NOTE) return true;
  if (format === 'ply-ascii' || format === 'ply-binary') return PLY_NOTES.includes(note);
  if (format !== 'obj') return STL_NOTES.includes(note);
  if ([...OBJ_NOTES, LEGACY_OBJ_NOTE, UV_AVAILABLE_NOTE, UV_UNAVAILABLE_NOTE].includes(note))
    return true;
  if (!note.startsWith('Ignored appearance/group statements: ') || !note.endsWith('.'))
    return false;
  const statements = note.slice('Ignored appearance/group statements: '.length, -1).split(', ');
  return (
    statements.length > 0 &&
    statements.every((command) => IGNORED_OBJ_STATEMENTS.includes(command)) &&
    [...new Set(statements)].sort().join(', ') === statements.join(', ')
  );
}

const bounds = meshBounds;
/** Maximum bounding-box extent in meters; this does not rescale geometry. */
export function importedMeshSize(mesh: ImportedMeshData): number {
  return bounds(mesh.positions).size;
}

/** Validate saved scientific data without repairing, welding, recentering, or trusting metadata. */
export function validateImportedMesh(value: unknown): ImportedMeshData {
  if (!value || typeof value !== 'object') return fail('missing mesh payload');
  const input = value as Record<string, unknown>;
  if (
    !Array.isArray(input.positions) ||
    input.positions.length < 9 ||
    input.positions.length % 3 ||
    input.positions.length > MAX_IMPORTED_VERTICES * 3
  )
    return fail('invalid or excessive vertex array');
  if (
    !Array.isArray(input.indices) ||
    input.indices.length < 3 ||
    input.indices.length % 3 ||
    input.indices.length > MAX_IMPORTED_TRIANGLES * 3
  )
    return fail('invalid or excessive triangle array');
  const positions: number[] = [],
    indices: number[] = [];
  for (const value of input.positions) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1000)
      return fail('positions must be finite centered meter coordinates');
    positions.push(value);
  }
  for (const value of input.indices) {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= positions.length / 3
    )
      return fail('triangle index is out of range');
    indices.push(value);
  }
  const box = bounds(positions);
  if (box.size < 1e-6 || box.size > 1000)
    return fail('maximum extent must be between 0.000001 and 1000 meters');
  if (box.min.some((v, axis) => Math.abs(v + box.max[axis]) > Math.max(1e-12, box.size * 1e-10)))
    return fail('saved mesh positions must be centered at their bounding-box midpoint');
  if (!input.source || typeof input.source !== 'object') return fail('missing source metadata');
  const source = input.source as Record<string, unknown>;
  if (
    typeof source.name !== 'string' ||
    !source.name.trim() ||
    source.name.length > 255 ||
    /[\u0000-\u001f\u007f]/.test(source.name)
  )
    return fail('source name must be 1–255 printable characters');
  if (typeof source.format !== 'string' || !Object.hasOwn(INDEXING, source.format))
    return fail('unsupported source format');
  const format = source.format as ImportedMeshData['source']['format'];
  if (source.unit !== 'mm' && source.unit !== 'cm' && source.unit !== 'm' && source.unit !== 'in')
    return fail('unsupported source unit');
  if (source.scaleToMeters !== MESH_UNIT_SCALE[source.unit])
    return fail('source unit and meter scale disagree');
  if (source.indexing !== INDEXING[format])
    return fail('source format and indexing metadata disagree');
  if (
    !Array.isArray(source.centerMeters) ||
    source.centerMeters.length !== 3 ||
    [...source.centerMeters].some(
      (v) =>
        typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_SOURCE_COORDINATE_METERS
    )
  )
    return fail('invalid source center in meters');
  if (
    !Array.isArray(source.notes) ||
    source.notes.length > 32 ||
    [...source.notes].some(
      (note) => typeof note !== 'string' || note.length > 512 || /[\u0000-\u001f\u007f]/.test(note)
    )
  )
    return fail('invalid source notes');
  if (source.notes.some((note) => !allowedSourceNote(note, format)))
    return fail('source notes must use recognized importer wording');
  if (source.importLog !== undefined && !validImportLog(source.importLog))
    return fail('import log entries must use the recognized vocabulary in canonical order');
  let uvs: number[] | undefined;
  if (input.uvs !== undefined) {
    // UVs come from OBJ texture coordinates or from a chart stage (any source format).
    if (
      !Array.isArray(input.uvs) ||
      input.uvs.length !== (positions.length / 3) * 2 ||
      [...input.uvs].some((v) => typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e9)
    )
      return fail('UV coordinates must be finite bounded pairs for every declared position');
    uvs = [...input.uvs] as number[];
  }
  if (format.startsWith('stl') && new Set(indices).size !== positions.length / 3)
    return fail('STL metadata cannot contain unused declared vertices');
  let hasArea = false;
  const areaTolerance = box.size ** 2 * AREA_RELATIVE_TOLERANCE;
  for (let i = 0; i < indices.length; i += 3)
    if (triangleArea(positions, indices[i], indices[i + 1], indices[i + 2]) > areaTolerance) {
      hasArea = true;
      break;
    }
  if (!hasArea) return fail('all triangles are degenerate at the documented area tolerance');
  return {
    positions,
    indices,
    ...(uvs ? { uvs } : {}),
    source: {
      name: source.name,
      format,
      unit: source.unit,
      scaleToMeters: source.scaleToMeters as number,
      centerMeters: [...source.centerMeters] as Vec3,
      indexing: source.indexing as ImportedMeshData['source']['indexing'],
      notes: [...source.notes] as string[],
      ...(source.importLog
        ? {
            importLog: (source.importLog as ImportLogEntry[]).map(({ code, count }) => ({
              code,
              count,
            })),
          }
        : {}),
    },
  };
}

/** Centered meter coordinates of a parsed source, before the working-size limits apply. */
export interface RawMesh {
  positions: number[];
  indices: number[];
  uvs?: number[];
  source: ImportedMeshData['source'];
  /** Maximum bounding-box extent in meters. */
  size: number;
}

/**
 * Tolerant OBJ/STL/PLY import: preserve axes and scale, then translate the bounding-box midpoint
 * to zero. Positions are never welded or moved otherwise; deviations from the strict v1 subset are
 * counted in `source.importLog`. Raw limits: 256 MiB, 2,000,000 vertices and triangles.
 */
export function parseRawMesh(
  data: ArrayBuffer,
  options: { name: string; format: MeshFileFormat; unit: MeshUnit },
  context?: GenerationContext
): RawMesh {
  checkpoint(context);
  if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > MAX_IMPORT_BYTES)
    return fail(`file must contain 1–${MAX_IMPORT_BYTES} bytes`);
  if (
    !options ||
    (options.format !== 'obj' && options.format !== 'stl' && options.format !== 'ply') ||
    !Object.hasOwn(MESH_UNIT_SCALE, options.unit)
  )
    return fail('unsupported file format or declared unit');
  const log = new ImportLog();
  const parsed: {
    positions: number[];
    indices: number[];
    uvs?: number[];
    notes: string[];
    format: ImportedMeshData['source']['format'];
  } =
    options.format === 'obj'
      ? { ...parseObj(data, log, context), format: 'obj' }
      : options.format === 'stl'
        ? parseStl(data, log, context)
        : parsePly(data, log, context);
  if (parsed.positions.length < 9 || parsed.indices.length < 3)
    return fail('the file contains no readable triangle');
  const scale = MESH_UNIT_SCALE[options.unit];
  for (let i = 0; i < parsed.positions.length; i++) {
    parsed.positions[i] *= scale;
    if (
      !Number.isFinite(parsed.positions[i]) ||
      Math.abs(parsed.positions[i]) > MAX_SOURCE_COORDINATE_METERS
    )
      return fail('source coordinates must be finite and within ±1e9 meters');
  }
  const box = bounds(parsed.positions),
    center = box.min.map((v, axis) => v / 2 + box.max[axis] / 2) as Vec3;
  if (!(box.size >= 1e-6 && box.size <= 1000))
    return fail('maximum extent must be between 0.000001 and 1000 meters');
  for (let i = 0; i < parsed.positions.length; i++) parsed.positions[i] -= center[i % 3];
  // A first subtraction can retain a midpoint residual of one source-offset ULP.
  // Recenter the small coordinates again, without changing axes or scale.
  const centeredBox = bounds(parsed.positions),
    correction = centeredBox.min.map((v, axis) => v / 2 + centeredBox.max[axis] / 2) as Vec3;
  for (let i = 0; i < parsed.positions.length; i++) parsed.positions[i] -= correction[i % 3];
  for (let axis = 0; axis < 3; axis++) center[axis] += correction[axis];
  if (Math.max(...center.map(Math.abs)) / box.size > 1e7) parsed.notes.push(HIGH_OFFSET_NOTE);
  const importLog = log.entries();
  return {
    positions: parsed.positions,
    indices: parsed.indices,
    ...(parsed.uvs ? { uvs: parsed.uvs } : {}),
    source: {
      name: options.name,
      format: parsed.format,
      unit: options.unit,
      scaleToMeters: scale,
      centerMeters: center,
      indexing: INDEXING[parsed.format],
      notes: parsed.notes,
      ...(importLog.length ? { importLog } : {}),
    },
    size: box.size,
  };
}

/** True when a raw import fits the stored working limits without reduction. */
export function withinWorkingLimits(raw: Pick<RawMesh, 'positions' | 'indices'>): boolean {
  return (
    raw.positions.length / 3 <= MAX_IMPORTED_VERTICES &&
    raw.indices.length / 3 <= MAX_IMPORTED_TRIANGLES
  );
}

/** Import at working size: raw parsing followed by the stored-mesh validation. */
export function parseMeshFile(
  data: ArrayBuffer,
  options: { name: string; format: MeshFileFormat; unit: MeshUnit },
  context?: GenerationContext
): { mesh: ImportedMeshData; size: number } {
  const raw = parseRawMesh(data, options, context);
  if (raw.positions.length / 3 > MAX_IMPORTED_VERTICES)
    return fail(
      `vertex limit exceeded: ${raw.positions.length / 3} declared vertices; reduce to the ${MAX_IMPORTED_VERTICES}-vertex working size first`
    );
  if (raw.indices.length / 3 > MAX_IMPORTED_TRIANGLES)
    return fail(
      `triangle limit exceeded: ${raw.indices.length / 3} triangles; reduce to the ${MAX_IMPORTED_TRIANGLES}-triangle working size first`
    );
  checkpoint(context, 0.9, 'Validating imported geometry');
  const mesh = validateImportedMesh(raw);
  checkpoint(context, 1, 'Mesh ready for inspection');
  return { mesh, size: raw.size };
}

/** Local incidence/link and geometric measurements; no global intersection or physical certificate. */
export function analyzeImportedMesh(input: ImportedMeshData): ImportedMeshReport {
  const mesh = validateImportedMesh(input),
    analysis = analyzeMesh(mesh.positions, mesh.indices),
    {
      bounds: box,
      areaTolerance,
      boundaryEdges,
      nonManifoldEdges,
      nonManifoldVertices,
      inconsistentEdges,
      components,
      isolatedVertices,
      defects,
    } = analysis,
    collapsed = analysis.collapsedTriangles,
    degenerates = analysis.degenerateTriangles,
    duplicates = analysis.duplicateTriangles,
    volume = analysis.signedVolumeM3;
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
  const near = defects.nearCoincident;
  diagnostic(
    'near-coincident',
    'Near-coincident distinct vertices',
    near.pairCount,
    `Pairs of distinct used vertices no farther apart than the detection distance; ${near.vertices.toLocaleString('en-US')} vertices take part. Detection only: nothing is welded or moved.${near.truncated ? ' The search reached its work bound, so the counts are lower bounds.' : ''}`,
    `Spatial hash with cell size equal to the distance (maximum bounding-box extent × ${NEAR_COINCIDENT_RELATIVE_TOLERANCE}); Euclidean distance ≤ distance; unused vertices excluded.`
  );
  diagnostics[diagnostics.length - 1].units = 'vertex pairs';
  diagnostics[diagnostics.length - 1].tolerance = near.toleranceM;
  diagnostics[diagnostics.length - 1].toleranceUnits = 'm';
  diagnostic(
    'boundary-curves',
    'Boundary curves',
    defects.boundaryCurves.length,
    'Connected groups of boundary edges: openings, holes or free edges. Curves through non-manifold vertices may merge.',
    'Connected components of edges with incidence exactly 1.',
    'info'
  );
  const crossings = defects.selfIntersections;
  diagnostic(
    'self-intersections',
    'Self-intersecting triangle pairs',
    crossings.pairCount,
    `Pairs of triangles that share no vertex index and intersect as closed triangles; ${crossings.triangles.length.toLocaleString('en-US')} listed triangles take part. Pairs sharing a vertex are not tested, so folds at a shared vertex or edge are not reported. Detection only.${crossings.truncated ? ' The search reached its work bound, so the count is a lower bound.' : ''}`,
    'Bounding-volume hierarchy self-traversal; Möller (1997) interval test with plane distances below 1e-12 × coordinate size treated as zero (floating-point predicate, not exact).'
  );
  diagnostics[diagnostics.length - 1].units = 'triangle pairs';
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
      vertices: analysis.vertices,
      usedVertices: analysis.usedVertices,
      triangles: analysis.triangles,
      incidenceTriangles: analysis.triangles - collapsed,
      collapsedTriangles: collapsed,
      edges: analysis.edges,
      components,
      boundaryEdges,
      nonManifoldEdges,
      nonManifoldVertices,
      inconsistentEdges,
      degenerateTriangles: degenerates,
      duplicateTriangles: duplicates,
      isolatedVertices,
      euler: analysis.euler,
      areaM2: analysis.areaM2,
      boundsMin: box.min,
      boundsMax: box.max,
      extent: box.extent,
      signedVolumeM3: volumeEligible ? volume : null,
    },
    diagnostics,
    defects,
  };
}

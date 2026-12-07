import type {
  GenerationContext,
  ImportedMeshData,
  MeshRawSource,
  MeshStage,
  MeshStageChain,
  MeshStageKind,
  MeshStageParam,
  Vec3,
} from '../core/types';
import {
  AREA_RELATIVE_TOLERANCE,
  meshBounds,
  NEAR_COINCIDENT_RELATIVE_TOLERANCE,
} from './analysis';
import { buildTriangleBvh, measuredDeviation } from './bvh';
import { CHART_METHOD, chartMesh, SOLVER_TOLERANCE } from './chart';
import { cleanupMesh, featureReport, type FeatureReport } from './cleanup';
import { decimateMesh, DECIMATION_METHOD } from './decimate';
import { fillHoles, type HoleReport } from './holes';
import { selfIntersections } from './intersect';
import { edgeLengthStats, REMESH_METHOD, remeshIsotropic } from './remesh';
import {
  cleanTriangles,
  cutNonManifold,
  orientMesh,
  removeSmallComponents,
  repairSelfIntersections,
  sewCracks,
  weldVertices,
  type NonManifoldSpot,
  type PieceReport,
  type RepairRegion,
} from './repair';

/** Two independent FNV-1a lanes: a 64-bit content signature for staleness, not security. */
export function hash64(text: string): string {
  let a = 0x811c9dc5,
    b = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000197) ^ (b >>> 13);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
const rootFingerprints = new WeakMap<ImportedMeshData, string>();
function meshFingerprint(mesh: ImportedMeshData): string {
  let value = Object.isFrozen(mesh) ? rootFingerprints.get(mesh) : undefined;
  if (!value) {
    value = hash64(JSON.stringify(mesh));
    if (Object.isFrozen(mesh)) rootFingerprints.set(mesh, value);
  }
  return value;
}
/** Whether the recipe has an enabled stage that reads the knit scale. */
export function usesKnitScale(stages: readonly MeshStage[]): boolean {
  return stages.some((s) => s.enabled && stageDefinition(s.kind).usesKnitScale);
}
/**
 * Signature of the root and the recipe; identical recipes on identical roots reproduce results.
 * The knit scale is included only while an enabled stage reads it.
 */
export function recipeSignature(
  root: ImportedMeshData,
  stages: readonly MeshStage[],
  knitScaleM?: number
): string {
  const scale = knitScaleM !== undefined && usesKnitScale(stages) ? `|k${knitScaleM}` : '';
  return hash64(`${meshFingerprint(root)}|${JSON.stringify(stages)}${scale}`);
}
export function chainIsStale(chain: MeshStageChain): boolean {
  return recipeSignature(chain.root, chain.stages, chain.knitScaleM) !== chain.resultSignature;
}
/**
 * Whether a mesh's UVs were made by the chart stage rather than supplied in an OBJ file: STL and
 * PLY sources carry no UVs, and an OBJ counts when its up-to-date recipe ends with a chart stage.
 */
export function chartMadeByStage(mesh: ImportedMeshData, chain?: MeshStageChain): boolean {
  if (!mesh.uvs) return false;
  if (mesh.source.format !== 'obj') return true;
  return (
    !!chain && !chainIsStale(chain) && chain.stages.some((s) => s.kind === 'chart' && s.enabled)
  );
}

export interface ParameterSpec {
  label: string;
  /** number (default), boolean switch, or sorted unique non-negative integer list. */
  type?: 'number' | 'boolean' | 'indices';
  min?: number;
  max?: number;
  integer?: boolean;
  /** Display units: 'mm' values are stored in meters and shown in millimeters. */
  units?: 'mm' | '%';
  /** Index lists only: may be absent (treated as empty), so earlier recipes keep their signature. */
  optional?: boolean;
}
export interface StageMeasure {
  label: string;
  value: number;
  /** 'm' and 'm²' are shown in mm and mm²; other units are counts. */
  units: string;
}
export interface StageSummary {
  kind: MeshStageKind;
  inputVertices: number;
  inputTriangles: number;
  outputVertices: number;
  outputTriangles: number;
  measures: StageMeasure[];
  notes: string[];
  /** Repair regions in stage-input order (self-intersection repair). */
  regions?: RepairRegion[];
  /** Boundary loops in stage-input order with world-meter centres (hole stage). */
  holes?: HoleReport[];
  /** Vertex-connected pieces in stage-input order with world-meter centres (components stage). */
  pieces?: PieceReport[];
  /** Non-manifold spots in stage-input order with world-meter centres (non-manifold stage). */
  spots?: NonManifoldSpot[];
  chart?: ChartSummary;
}
/** Chart stage choices as used, with world-meter points, for review and editing. */
export interface ChartSummary {
  /** Stage-input vertex ids of the opening centres or slit ends (empty for open pieces). */
  endpoints: number[];
  endpointPoints: Vec3[];
  /** Sorted corner positions along the disk boundary loop. */
  corners: number[];
  /** Corner points in sorted position order. */
  cornerPoints: Vec3[];
  boundaryVertices: number;
  autoCorners: boolean;
}
type Params = Record<string, MeshStageParam>;
interface StageOutput {
  mesh: ImportedMeshData;
  measures: StageMeasure[];
  notes: string[];
  regions?: RepairRegion[];
  holes?: HoleReport[];
  pieces?: PieceReport[];
  spots?: NonManifoldSpot[];
  chart?: ChartSummary;
}
/** Chain-level settings shared by stages. */
export interface StageEnvironment {
  knitScaleM?: number;
}
interface StageDefinition {
  kind: MeshStageKind;
  label: string;
  description: string;
  methodVersion: string;
  params: Record<string, ParameterSpec>;
  /** The stage reads the chain's knit scale (gauge-dependent). */
  usesKnitScale?: boolean;
  defaults(mesh: ImportedMeshData, environment?: StageEnvironment): Params;
  run(
    mesh: ImportedMeshData,
    params: Params,
    context?: GenerationContext,
    environment?: StageEnvironment
  ): StageOutput;
}

/** Report items with centres moved from the stage input's centered frame to world meters. */
function worldCenters<T extends { center: [number, number, number] }>(
  mesh: ImportedMeshData,
  items: T[]
): T[] {
  return items.map((item) => ({
    ...item,
    center: item.center.map((c, k) => c + mesh.source.centerMeters[k]) as Vec3,
  }));
}

/** Translate the bounding-box midpoint to zero (two passes, as on import) and keep placement. */
export function recenter(positions: number[], center: Vec3): { positions: number[]; center: Vec3 } {
  const out = positions.slice(),
    shifted = [...center] as Vec3;
  for (let pass = 0; pass < 2; pass++) {
    const box = meshBounds(out),
      mid = box.min.map((v, axis) => v / 2 + box.max[axis] / 2);
    for (let i = 0; i < out.length; i++) out[i] -= mid[i % 3];
    for (let axis = 0; axis < 3; axis++) shifted[axis] += mid[axis];
  }
  return { positions: out, center: shifted };
}
/** A processed mesh keeps its source provenance; positions are recentered with placement kept. */
export function derivedMesh(
  source: ImportedMeshData,
  positions: number[],
  indices: number[],
  uvs?: number[]
): ImportedMeshData {
  const centered = recenter(positions, source.source.centerMeters);
  return {
    positions: centered.positions,
    indices,
    ...(uvs ? { uvs } : {}),
    source: {
      ...source.source,
      centerMeters: centered.center,
      notes: [...source.source.notes],
      ...(source.source.importLog
        ? { importLog: source.source.importLog.map((e) => ({ ...e })) }
        : {}),
    },
  };
}
/** World-space (uncentered, meter) positions for distance measurements across stages. */
function worldPositions(mesh: ImportedMeshData): Float64Array {
  const out = new Float64Array(mesh.positions.length);
  for (let i = 0; i < out.length; i++) out[i] = mesh.positions[i] + mesh.source.centerMeters[i % 3];
  return out;
}
function usedVertices(indices: readonly number[], vertexCount: number): Uint32Array {
  const used = new Uint8Array(vertexCount);
  for (const v of indices) used[v] = 1;
  const list: number[] = [];
  for (let v = 0; v < vertexCount; v++) if (used[v]) list.push(v);
  return Uint32Array.from(list);
}
/** Maximum and RMS distance from the used vertices of `from` to the surface of `to`, meters. */
export function stageDeviation(
  from: ImportedMeshData,
  to: ImportedMeshData,
  checkpoint?: (fraction: number) => void
): { max: number; rms: number } {
  const target = buildTriangleBvh(worldPositions(to), to.indices);
  return measuredDeviation(
    worldPositions(from),
    usedVertices(from.indices, from.positions.length / 3),
    target,
    checkpoint
  );
}

const extent = (mesh: ImportedMeshData) => meshBounds(mesh.positions).size;
const tolerance = (label: string): ParameterSpec => ({ label, min: 0, max: 1000, units: 'mm' });
function deviationMeasures(input: ImportedMeshData, output: ImportedMeshData): StageMeasure[] {
  const d = stageDeviation(input, output);
  return [
    { label: 'Measured maximum deviation', value: d.max, units: 'm' },
    { label: 'Measured RMS deviation', value: d.rms, units: 'm' },
  ];
}
const UVS_DROPPED =
  'UVs were removed: the repair joined vertices with different UVs or added vertices without them.';
function repaired(
  input: ImportedMeshData,
  mesh: { positions: number[]; indices: number[]; uvs?: number[] }
): ImportedMeshData {
  return derivedMesh(input, mesh.positions, mesh.indices, mesh.uvs);
}
const input = (mesh: ImportedMeshData) => ({
  positions: mesh.positions,
  indices: mesh.indices,
  ...(mesh.uvs ? { uvs: mesh.uvs } : {}),
});

const weld: StageDefinition = {
  kind: 'weld',
  label: 'Weld coincident vertices',
  description:
    'Merges used vertices within the tolerance (spatial hash, closed transitively); each cluster keeps its lowest-numbered vertex position. Triangles collapsed by welding are left for the cleanup stage.',
  methodVersion: 'weld-spatial-hash/v1',
  params: { toleranceM: tolerance('Weld tolerance') },
  defaults: (mesh) => ({ toleranceM: extent(mesh) * NEAR_COINCIDENT_RELATIVE_TOLERANCE }),
  run(mesh, params) {
    const r = weldVertices(input(mesh), params.toleranceM as number),
      output = repaired(mesh, r.mesh);
    return {
      mesh: output,
      measures: [
        { label: 'Vertices merged', value: r.merged, units: 'vertices' },
        { label: 'Maximum vertex displacement', value: r.maxMoveM, units: 'm' },
        { label: 'Triangles collapsed by welding', value: r.collapsedCreated, units: 'triangles' },
      ],
      notes: [
        ...(r.truncated
          ? ['The proximity search reached its work bound; some pairs were not merged.']
          : []),
        ...(r.uvsDropped ? [UVS_DROPPED] : []),
      ],
    };
  },
};
const sew: StageDefinition = {
  kind: 'sew',
  label: 'Sew cracks',
  description:
    'Closes cracks between boundary curves within the tolerance: merges nearby boundary vertices not joined by an edge, and splits a boundary edge at a boundary vertex lying on it (T-junction), reusing existing vertices.',
  methodVersion: 'sew-boundary-tjunction/v1',
  params: { toleranceM: tolerance('Sew tolerance') },
  defaults: (mesh) => ({ toleranceM: extent(mesh) * 1e-3 }),
  run(mesh, params) {
    const r = sewCracks(input(mesh), params.toleranceM as number),
      output = repaired(mesh, r.mesh);
    return {
      mesh: output,
      measures: [
        { label: 'Boundary vertices merged', value: r.merged, units: 'vertices' },
        { label: 'Boundary edges split', value: r.splitEdges, units: 'edges' },
        { label: 'Boundary edges before', value: r.boundaryBefore, units: 'edges' },
        { label: 'Boundary edges after', value: r.boundaryAfter, units: 'edges' },
        ...deviationMeasures(mesh, output),
      ],
      notes: r.uvsDropped ? [UVS_DROPPED] : [],
    };
  },
};
const clean: StageDefinition = {
  kind: 'clean',
  label: 'Remove degenerate and duplicate triangles',
  description:
    'Removes repeated-index and duplicate triangles, collapses the short edge of needles, and removes zero-area caps by splitting the neighbour across their long edge, which keeps the surface closed.',
  methodVersion: 'clean-needle-cap/v1',
  params: { needleM: tolerance('Needle edge length') },
  defaults: (mesh) => ({ needleM: extent(mesh) * 1e-4 }),
  run(mesh, params) {
    const size = extent(mesh),
      r = cleanTriangles(
        input(mesh),
        params.needleM as number,
        size * size * AREA_RELATIVE_TOLERANCE
      ),
      output = repaired(mesh, r.mesh);
    return {
      mesh: output,
      measures: [
        { label: 'Collapsed triangles removed', value: r.collapsedRemoved, units: 'triangles' },
        { label: 'Duplicate triangles removed', value: r.duplicatesRemoved, units: 'triangles' },
        { label: 'Needle edges collapsed', value: r.needlesCollapsed, units: 'edges' },
        { label: 'Caps resolved by splitting', value: r.capsSplit, units: 'triangles' },
        { label: 'Boundary caps removed', value: r.degenerateRemoved, units: 'triangles' },
        {
          label: 'Degenerate triangles remaining',
          value: r.remainingDegenerate,
          units: 'triangles',
        },
        ...deviationMeasures(mesh, output),
      ],
      notes: r.droppedVertices ? [`${r.droppedVertices} unused vertices were dropped.`] : [],
    };
  },
};
const nonmanifold: StageDefinition = {
  kind: 'nonmanifold',
  label: 'Cut and stitch non-manifold elements',
  description:
    'Around edges with more than two triangles, keeps angular neighbours paired (consistent winding first, then the flattest continuation) and gives every other fan its own vertex copies; also separates triangles meeting only at a vertex. Positions do not move. Untick a spot to leave it unchanged.',
  methodVersion: 'nonmanifold-cut-stitch/v1',
  params: { leave: { label: 'Spots left unchanged', type: 'indices', optional: true } },
  defaults: () => ({}),
  run(mesh, params) {
    const r = cutNonManifold(input(mesh), (params.leave as number[] | undefined) ?? []);
    return {
      mesh: repaired(mesh, r.mesh),
      measures: [
        { label: 'Non-manifold edges before', value: r.nonManifoldEdgesBefore, units: 'edges' },
        {
          label: 'Non-manifold vertices before',
          value: r.nonManifoldVerticesBefore,
          units: 'vertices',
        },
        { label: 'Vertex copies added', value: r.addedVertices, units: 'vertices' },
        { label: 'Non-manifold edges after', value: r.nonManifoldEdgesAfter, units: 'edges' },
        {
          label: 'Non-manifold vertices after',
          value: r.nonManifoldVerticesAfter,
          units: 'vertices',
        },
      ],
      notes: [],
      spots: worldCenters(mesh, r.spots),
    };
  },
};
const orient: StageDefinition = {
  kind: 'orient',
  label: 'Orient consistently',
  description:
    'Propagates winding across two-sided edges per piece; cuts non-orientable pieces along the conflicting edges found (not guaranteed minimal). Closed pieces face outward by signed volume; open pieces keep the winding of the larger area. "Flip all" reverses the result.',
  methodVersion: 'orient-bfs-volume/v1',
  params: { flipAll: { label: 'Flip all', type: 'boolean' } },
  defaults: () => ({ flipAll: false }),
  run(mesh, params) {
    const r = orientMesh(input(mesh), params.flipAll as boolean);
    return {
      mesh: repaired(mesh, r.mesh),
      measures: [
        { label: 'Triangles flipped', value: r.flippedTriangles, units: 'triangles' },
        { label: 'Pieces', value: r.pieces, units: 'pieces' },
        { label: 'Closed pieces', value: r.closedPieces, units: 'pieces' },
        { label: 'Conflicting edges cut', value: r.conflictEdges, units: 'edges' },
      ],
      notes: r.conflictEdges
        ? [`Non-orientable pieces were cut open; ${r.addedVertices} vertex copies were added.`]
        : [],
    };
  },
};
const components: StageDefinition = {
  kind: 'components',
  label: 'Remove small components',
  description:
    'Removes vertex-connected pieces whose area is below the given share of the total area; the largest piece always stays. Tick or untick a piece to remove or keep it.',
  methodVersion: 'components-area-fraction/v1',
  params: {
    minAreaPercent: { label: 'Minimum share of total area', min: 0, max: 100, units: '%' },
    remove: { label: 'Pieces to remove', type: 'indices', optional: true },
    keep: { label: 'Pieces to keep', type: 'indices', optional: true },
  },
  defaults: () => ({ minAreaPercent: 1 }),
  run(mesh, params) {
    const r = removeSmallComponents(input(mesh), (params.minAreaPercent as number) / 100, {
      remove: (params.remove as number[] | undefined) ?? [],
      keep: (params.keep as number[] | undefined) ?? [],
    });
    return {
      mesh: repaired(mesh, r.mesh),
      measures: [
        { label: 'Pieces removed', value: r.removedComponents, units: 'pieces' },
        { label: 'Triangles removed', value: r.removedTriangles, units: 'triangles' },
        { label: 'Area removed', value: r.removedAreaM2, units: 'm²' },
        { label: 'Pieces kept', value: r.keptComponents, units: 'pieces' },
      ],
      notes: [],
      pieces: worldCenters(mesh, r.pieces),
    };
  },
};
const selfintersect: StageDefinition = {
  kind: 'selfintersect',
  label: 'Repair self-intersections',
  description:
    'Deletes each region of intersecting triangles plus a margin of vertex rings, refills the closed holes with the Liepa (2003) filler, and keeps a patch only if it meets no remaining triangle; otherwise the region is restored. Untick a region to leave it unchanged.',
  methodVersion: 'selfintersect-moller-liepa/v1',
  params: {
    marginRings: { label: 'Margin (vertex rings)', min: 0, max: 4, integer: true },
    skipRegions: { label: 'Regions left unchanged', type: 'indices' },
  },
  defaults: () => ({ marginRings: 1, skipRegions: [] }),
  run(mesh, params, context) {
    const r = repairSelfIntersections(input(mesh), {
        marginRings: params.marginRings as number,
        skip: params.skipRegions as number[],
        context,
      }),
      output = repaired(mesh, r.mesh),
      tally = (status: RepairRegion['status']) =>
        r.regions.filter((g) => g.status === status).length;
    return {
      mesh: output,
      measures: [
        { label: 'Intersecting pairs before', value: r.pairsBefore, units: 'pairs' },
        { label: 'Intersecting pairs after', value: r.pairsAfter, units: 'pairs' },
        { label: 'Regions repaired', value: tally('repaired'), units: 'regions' },
        {
          label: 'Regions restored (patch still intersecting)',
          value: tally('reverted'),
          units: 'regions',
        },
        {
          label: 'Regions restored (hole not fillable)',
          value: tally('unfilled'),
          units: 'regions',
        },
        { label: 'New vertices', value: r.newVertices, units: 'vertices' },
        ...(r.pairsBefore ? deviationMeasures(mesh, output) : []),
      ],
      notes: [
        'Pairs of triangles that share a vertex (same index or identical position) are not tested.',
        ...(r.truncated
          ? ['The intersection search reached its work bound; counts are lower bounds.']
          : []),
        ...(r.uvsDropped ? [UVS_DROPPED] : []),
      ],
      // Region centres in world meters (source placement), comparable across stages.
      regions: r.regions.map((g) => ({
        ...g,
        center: g.center.map((c, k) => c + mesh.source.centerMeters[k]) as Vec3,
      })),
    };
  },
};

const DEGREES = Math.PI / 180;
function featureMeasures(f: FeatureReport, spikes: boolean): StageMeasure[] {
  return [
    { label: 'Crease edges', value: f.creaseEdges, units: 'edges' },
    { label: 'Crease length', value: f.creaseLengthM, units: 'm' },
    ...(f.creaseFragmentEdges
      ? [
          {
            label: 'Crease fragments ignored (short or branching)',
            value: f.creaseFragmentEdges,
            units: 'edges',
          },
        ]
      : []),
    { label: 'Handles (genus, report only)', value: f.handles, units: 'handles' },
    ...(f.unclassifiedPieces
      ? [
          {
            label: 'Pieces not classified (not manifold)',
            value: f.unclassifiedPieces,
            units: 'pieces',
          },
        ]
      : []),
    ...(spikes
      ? [{ label: 'Small spikes (report only)', value: f.spikes, units: 'vertices' }]
      : []),
  ];
}
export const CLEANUP_NEEDS_KNIT_SCALE =
  'No knit scale is set, so nothing was changed; set a knit scale to smooth and clean at knit scale.';
const cleanup: StageDefinition = {
  kind: 'cleanup',
  label: 'Knit-scale cleanup',
  description:
    'Smooths noise smaller than a few knitted loops with Taubin λ|μ steps (λ 0.5, μ −0.53, uniform weights; Taubin 1995); every vertex stays within the maximum movement of its input position. Crease edges (dihedral angle at or above the crease angle) are kept: vertices on one crease move only along it, crease ends and junctions stay fixed, boundary vertices stay fixed. Optionally removes boundary teeth, closes boundary notches and smooths boundary curves within the same limit. Creases, handles and small spikes are reported, not changed.',
  methodVersion: 'cleanup-taubin-boundary/v1',
  usesKnitScale: true,
  params: {
    iterations: { label: 'Smoothing iterations', min: 0, max: 100, integer: true },
    maxMovement: { label: 'Maximum vertex movement (× knit scale)', min: 0, max: 10 },
    creaseAngle: { label: 'Crease angle (degrees)', min: 1, max: 180 },
    boundary: { label: 'Clean ragged boundaries', type: 'boolean' },
    toothSize: { label: 'Boundary teeth and notches below (× knit scale)', min: 0, max: 10 },
  },
  defaults: () => ({
    iterations: 10,
    maxMovement: 0.25,
    creaseAngle: 60,
    boundary: true,
    toothSize: 1,
  }),
  run(mesh, params, _context, environment) {
    const knitScaleM = environment?.knitScaleM,
      creaseAngleRad = (params.creaseAngle as number) * DEGREES;
    if (knitScaleM === undefined)
      return {
        mesh,
        measures: featureMeasures(featureReport(input(mesh), { creaseAngleRad, smallM: 0 }), false),
        notes: [CLEANUP_NEEDS_KNIT_SCALE],
      };
    const limit = (params.maxMovement as number) * knitScaleM,
      smallM = 3 * knitScaleM,
      r = cleanupMesh(input(mesh), {
        iterations: params.iterations as number,
        maxDeviationM: limit,
        creaseAngleRad,
        boundary: params.boundary as boolean,
        toothM: (params.toothSize as number) * knitScaleM,
        smallM,
        minCreaseLineM: 2 * knitScaleM,
      }),
      output = repaired(mesh, r.mesh),
      b = r.boundary;
    return {
      mesh: output,
      measures: [
        { label: 'Movement limit', value: limit, units: 'm' },
        {
          label: 'Largest vertex movement',
          value: Math.max(r.smooth.maxMoveM, b?.maxMoveM ?? 0),
          units: 'm',
        },
        { label: 'Vertices moved', value: r.smooth.movedVertices, units: 'vertices' },
        {
          label: 'Vertices held at the movement limit',
          value: r.smooth.clampedVertices,
          units: 'vertices',
        },
        {
          label: 'Fixed vertices (boundary, crease ends, non-manifold)',
          value: r.smooth.fixedVertices,
          units: 'vertices',
        },
        ...(b
          ? [
              { label: 'Boundary teeth removed', value: b.teethRemoved, units: 'triangles' },
              { label: 'Boundary notches closed', value: b.notchesFilled, units: 'triangles' },
              { label: 'Boundary vertices smoothed', value: b.smoothedVertices, units: 'vertices' },
              { label: 'Boundary corners kept', value: b.corners, units: 'vertices' },
            ]
          : []),
        ...deviationMeasures(mesh, output),
        ...featureMeasures(r.features, true),
      ],
      notes: [
        `Crease lines: chains of edges at or above the crease angle that turn less than 45° per vertex and run at least 2 × knit scale; shorter or branching fragments are treated as noise.`,
        `Spikes: interior vertices with a surface angle below 60° whose edges are all shorter than 3 × knit scale (${(smallM * 1000).toPrecision(3)} mm).`,
        'Handles and spikes are listed for review; cleanup does not change them.',
      ],
    };
  },
};

export const NEEDS_KNIT_SCALE =
  'No knit scale is set, so nothing is suggested; set a knit scale or tick holes to fill them.';
const HOLE_STATUS_NOTE =
  'Hole numbers follow the stage input and can change when earlier stages change.';
const holes: StageDefinition = {
  kind: 'holes',
  label: 'Fill holes',
  description:
    'Measures every boundary loop. Loops whose diameter (largest distance between two loop vertices) is below the multiplier times the knit scale are suggested for filling; larger loops stay open. Tick or untick any hole to override; the stages run again at once. Filling uses the Liepa (2003) method; a patch that would cross the surface or another patch is not applied.',
  methodVersion: 'holes-liepa/v1',
  usesKnitScale: true,
  params: {
    multiplier: { label: 'Fill below (× knit scale)', min: 0, max: 1000 },
    fill: { label: 'Holes to fill', type: 'indices' },
    keep: { label: 'Holes to keep open', type: 'indices' },
  },
  defaults: () => ({ multiplier: 3, fill: [], keep: [] }),
  run(mesh, params, _context, environment) {
    const knitScaleM = environment?.knitScaleM,
      r = fillHoles(input(mesh), {
        ...(knitScaleM !== undefined ? { knitScaleM } : {}),
        multiplier: params.multiplier as number,
        fill: params.fill as number[],
        keep: params.keep as number[],
      }),
      output = r.newTriangles ? repaired(mesh, r.mesh) : mesh,
      tally = (status: HoleReport['status']) => r.holes.filter((h) => h.status === status).length;
    return {
      mesh: output,
      measures: [
        { label: 'Boundary loops', value: r.holes.length, units: 'loops' },
        {
          label: 'Suggested for filling',
          value: r.holes.filter((h) => h.suggested).length,
          units: 'loops',
        },
        { label: 'Holes filled', value: tally('filled'), units: 'loops' },
        { label: 'Kept open', value: tally('kept'), units: 'loops' },
        {
          label: 'Not filled (longer than the filler limit)',
          value: tally('too-long'),
          units: 'loops',
        },
        {
          label: 'Not filled (loop touches itself or another loop)',
          value: tally('not-simple'),
          units: 'loops',
        },
        {
          label: 'Not filled (patch would cross the surface)',
          value: tally('intersecting'),
          units: 'loops',
        },
        { label: 'New vertices', value: r.newVertices, units: 'vertices' },
        { label: 'New triangles', value: r.newTriangles, units: 'triangles' },
      ],
      notes: [
        ...(knitScaleM === undefined ? [NEEDS_KNIT_SCALE] : []),
        HOLE_STATUS_NOTE,
        'Patch triangles that share a vertex with the surface are not tested for crossings.',
        ...(r.checkTruncated
          ? ['The crossing check reached its work bound; some patches are unchecked.']
          : []),
        ...(r.uvsDropped ? [UVS_DROPPED] : []),
      ],
      holes: r.holes.map((h) => ({
        ...h,
        center: h.center.map((c, k) => c + mesh.source.centerMeters[k]) as Vec3,
      })),
    };
  },
};

const remesh: StageDefinition = {
  kind: 'remesh',
  label: 'Isotropic remesh',
  description:
    'Rebuilds the triangles with nearly equal edges near the target length (Botsch and Kobbelt 2004): long edges are split, short edges collapsed, edges flipped toward valence 6, and vertices moved along the surface and projected back onto the stage input. Boundary and crease lines are kept: corners stay fixed and line vertices stay on their line. A target of 0 uses the knit scale, or 1% of the bounding-box diagonal without one. Requires a manifold, consistently oriented mesh; UVs are removed.',
  methodVersion: REMESH_METHOD,
  usesKnitScale: true,
  params: {
    edgeLengthM: { label: 'Target edge length (0 = knit scale)', min: 0, max: 1000, units: 'mm' },
    iterations: { label: 'Iterations', min: 1, max: 20, integer: true },
    creaseAngle: { label: 'Crease angle (degrees)', min: 1, max: 180 },
  },
  defaults: () => ({ edgeLengthM: 0, iterations: 5, creaseAngle: 60 }),
  run(mesh, params, context, environment) {
    const knitScaleM = environment?.knitScaleM,
      set = params.edgeLengthM as number,
      diagonal = Math.hypot(...meshBounds(mesh.positions).extent),
      targetEdgeM = set > 0 ? set : (knitScaleM ?? diagonal / 100),
      source =
        set > 0
          ? 'the stage setting'
          : knitScaleM !== undefined
            ? 'the knit scale'
            : '1% of the bounding-box diagonal (no knit scale set)';
    const r = remeshIsotropic(
      { positions: mesh.positions, indices: mesh.indices },
      {
        targetEdgeM,
        iterations: params.iterations as number,
        creaseAngleRad: (params.creaseAngle as number) * DEGREES,
        maxTriangles: MAX_STAGE_TRIANGLES,
        context,
      }
    );
    const target = { label: 'Target edge length', value: targetEdgeM, units: 'm' };
    if (!r.mesh)
      return {
        mesh,
        measures: [
          target,
          { label: 'Expected triangles', value: r.estimatedTriangles, units: 'triangles' },
        ],
        notes: [`Not remeshed: ${r.reason} The mesh is unchanged.`],
      };
    const output = derivedMesh(mesh, r.mesh.positions, r.mesh.indices),
      stats = edgeLengthStats(r.mesh, targetEdgeM),
      forward = stageDeviation(mesh, output),
      back = stageDeviation(output, mesh),
      crossings = selfIntersections(output.positions, output.indices),
      // Only when crossings remain: how many the stage input already had.
      before = crossings.pairCount ? selfIntersections(mesh.positions, mesh.indices) : null;
    return {
      mesh: output,
      measures: [
        target,
        { label: 'Mean edge length', value: stats.meanM, units: 'm' },
        { label: 'Shortest edge', value: stats.minM, units: 'm' },
        { label: 'Longest edge', value: stats.maxM, units: 'm' },
        {
          label: 'Edges within 4/5 to 4/3 of the target',
          value: Math.round(stats.withinBand * 1000) / 10,
          units: '%',
        },
        {
          label: 'Interior vertices with valence 6',
          value: Math.round(stats.valence6 * 1000) / 10,
          units: '%',
        },
        { label: 'Edge splits', value: r.splits, units: 'splits' },
        { label: 'Edge collapses', value: r.collapses, units: 'collapses' },
        { label: 'Edge flips', value: r.flips, units: 'flips' },
        { label: 'Boundary edges before', value: r.boundaryEdges, units: 'edges' },
        { label: 'Crease edges kept as lines', value: r.creaseEdges, units: 'edges' },
        {
          label: 'Crease fragments ignored (short or branching)',
          value: r.creaseFragmentEdges,
          units: 'edges',
        },
        { label: 'Fixed corner vertices', value: r.corners, units: 'vertices' },
        { label: 'Measured maximum deviation (input to output)', value: forward.max, units: 'm' },
        { label: 'Measured maximum deviation (output to input)', value: back.max, units: 'm' },
        { label: 'Measured RMS deviation (output to input)', value: back.rms, units: 'm' },
        ...(before
          ? [
              {
                label: 'Self-intersecting triangle pairs before',
                value: before.pairCount,
                units: 'pairs',
              },
            ]
          : []),
        {
          label: 'Self-intersecting triangle pairs after',
          value: crossings.pairCount,
          units: 'pairs',
        },
      ],
      notes: [
        `Target edge length from ${source}.`,
        ...(crossings.truncated || before?.truncated
          ? ['The self-intersection check reached its work bound; the counts are lower bounds.']
          : []),
        ...(mesh.uvs ? ['UVs were removed: remeshing creates new vertices without UVs.'] : []),
      ],
    };
  },
};

export const MAX_STAGE_TRIANGLES = 200_000;
const reduce: StageDefinition = {
  kind: 'reduce',
  label: 'Reduce',
  description:
    'Quadric error metric edge collapse (Garland and Heckbert 1997). Boundary and non-manifold elements are locked; with UVs, endpoints keep their UVs. Geometry changes; the measured deviation is reported.',
  methodVersion: DECIMATION_METHOD,
  params: {
    targetTriangles: { label: 'Target triangles', min: 4, max: MAX_STAGE_TRIANGLES, integer: true },
  },
  defaults: (mesh) => ({
    targetTriangles: Math.max(
      4,
      Math.min(MAX_STAGE_TRIANGLES, Math.round(mesh.indices.length / 6))
    ),
  }),
  run(mesh, params, context) {
    const result = decimateMesh(
      { positions: mesh.positions, indices: mesh.indices, uvs: mesh.uvs },
      { targetTriangles: params.targetTriangles as number, context }
    );
    const output = derivedMesh(mesh, result.positions, result.indices, result.uvs);
    const deviation = stageDeviation(mesh, output);
    return {
      mesh: output,
      measures: [
        { label: 'Measured maximum deviation', value: deviation.max, units: 'm' },
        { label: 'Measured RMS deviation', value: deviation.rms, units: 'm' },
        { label: 'Edge collapses', value: result.collapses, units: 'collapses' },
        { label: 'Locked vertices', value: result.lockedVertices, units: 'vertices' },
      ],
      notes: [
        ...(result.reachedTarget
          ? []
          : [
              'The target was not reached: remaining collapses would violate the safety checks or locked elements.',
            ]),
        ...(result.droppedUnusedVertices
          ? [`${result.droppedUnusedVertices} unused declared vertices were dropped.`]
          : []),
        `Placement: ${result.placement === 'endpoint' ? 'endpoint (UVs kept single-valued)' : 'optimal quadric position'}.`,
      ],
    };
  },
};

const world = (mesh: ImportedMeshData, p: readonly number[]): Vec3 =>
  p.map((c, k) => c + mesh.source.centerMeters[k]) as Vec3;
const chart: StageDefinition = {
  kind: 'chart',
  label: 'Rectangular chart',
  description:
    'Keeps one piece, opens a closed piece (two openings around far-apart vertices, or one slit between them), cuts along short paths to a disk, chooses four boundary corners (the two ends of the cut on each opening rim or tube end; otherwise the sharpest turns; or your positions) and maps the disk onto a rectangle with Floater (2003) mean-value weights. The result is checked like a supplied OBJ chart and, if accepted, unlocks generation.',
  methodVersion: CHART_METHOD,
  params: {
    piece: { label: 'Piece (1 = largest area)', min: 1, max: 1_000_000, integer: true },
    slit: { label: 'Closed piece: one slit instead of two openings', type: 'boolean' },
    openingRadiusM: tolerance('Opening radius'),
    rotate: { label: 'Corner at chart origin (1–4)', min: 1, max: 4, integer: true },
    endpoints: { label: 'Opening or slit vertices', type: 'indices' },
    corners: { label: 'Corner positions on the boundary', type: 'indices' },
  },
  defaults: (mesh, environment) => ({
    piece: 1,
    slit: false,
    // D34: 10% of the bounding-box diagonal, never below 2 × knit scale (smaller openings
    // stretch the chart so much that generated cells can invert).
    openingRadiusM: Math.max(
      2 * (environment?.knitScaleM ?? 0),
      Math.hypot(...meshBounds(mesh.positions).extent) * 0.1
    ),
    rotate: 1,
    endpoints: [],
    corners: [],
  }),
  run(mesh, params, context) {
    const r = chartMesh(
        { positions: mesh.positions, indices: mesh.indices },
        {
          piece: (params.piece as number) - 1,
          slit: params.slit as boolean,
          openingRadiusM: params.openingRadiusM as number,
          endpoints: params.endpoints as number[],
          corners: params.corners as number[],
          rotate: (params.rotate as number) - 1,
          context,
        }
      ),
      output = r.mesh ? derivedMesh(mesh, r.mesh.positions, r.mesh.indices, r.mesh.uvs) : mesh;
    return {
      mesh: output,
      measures: [
        { label: 'Pieces', value: r.pieces, units: 'pieces' },
        {
          label: 'Triangles of other pieces dropped',
          value: r.droppedTriangles,
          units: 'triangles',
        },
        { label: 'Handles (genus) of the piece', value: r.genus, units: 'handles' },
        { label: 'Boundary loops before', value: r.boundariesBefore, units: 'loops' },
        { label: 'Triangles removed for openings', value: r.openedTriangles, units: 'triangles' },
        { label: 'Cut edges', value: r.cutEdges, units: 'edges' },
        { label: 'Cut length', value: r.cutLengthM, units: 'm' },
        { label: 'Edges split along chart sides', value: r.splitEdges, units: 'edges' },
        { label: 'Boundary vertices', value: r.boundaryVertices, units: 'vertices' },
        {
          label: 'Flipped or degenerate chart triangles',
          value: r.flippedTriangles,
          units: 'triangles',
        },
      ],
      notes: [
        ...(r.reason ? [`Not charted: ${r.reason} The mesh is unchanged.`] : []),
        ...(r.mesh
          ? [
              `BiCGSTAB: ${r.solverIterations} iterations, relative residual ${r.solverResidual.toExponential(1)} (target ${SOLVER_TOLERANCE.toExponential(0)}).`,
              'Chart distortion is not minimized; the chart check in the inspector reports the measured scale range.',
            ]
          : []),
        'Endpoint vertex numbers and corner positions follow the stage input and can change when earlier stages change.',
      ],
      chart: {
        endpoints: r.endpoints,
        endpointPoints: r.endpointPoints.map((p) => world(mesh, p)),
        corners: r.corners,
        // Sorted corner order; corner `rotate` is the chart origin.
        cornerPoints: r.corners.map((_, i) =>
          world(mesh, r.cornerPoints[(i - ((params.rotate as number) - 1) + 4) % 4])
        ),
        boundaryVertices: r.boundaryVertices,
        autoCorners: r.autoCorners,
      },
    };
  },
};

export const MESH_STAGE_DEFINITIONS: readonly StageDefinition[] = [
  weld,
  sew,
  clean,
  nonmanifold,
  orient,
  components,
  selfintersect,
  cleanup,
  holes,
  remesh,
  reduce,
  chart,
];
/** The standard repair set inserted by "Add recommended repairs". */
export const RECOMMENDED_REPAIRS: readonly MeshStageKind[] = [
  'weld',
  'sew',
  'clean',
  'nonmanifold',
  'orient',
  'components',
  'selfintersect',
];
export const MESH_STAGE_ORDER: readonly MeshStageKind[] = MESH_STAGE_DEFINITIONS.map((d) => d.kind);
export function stageDefinition(kind: MeshStageKind): StageDefinition {
  const definition = MESH_STAGE_DEFINITIONS.find((d) => d.kind === kind);
  if (!definition) throw new Error(`Unknown mesh stage kind '${kind}'.`);
  return definition;
}
export function newStage(
  kind: MeshStageKind,
  mesh: ImportedMeshData,
  environment?: StageEnvironment
): MeshStage {
  const definition = stageDefinition(kind);
  return {
    kind,
    enabled: true,
    params: definition.defaults(mesh, environment),
    methodVersion: definition.methodVersion,
  };
}
/** Insert or replace a stage in canonical order. */
export function withStage(stages: readonly MeshStage[], stage: MeshStage): MeshStage[] {
  return [...stages.filter((s) => s.kind !== stage.kind), stage].sort(
    (a, b) => MESH_STAGE_ORDER.indexOf(a.kind) - MESH_STAGE_ORDER.indexOf(b.kind)
  );
}

function fail(message: string): never {
  throw new Error(`Mesh stages: ${message}`);
}
export function validateStage(value: unknown): MeshStage {
  if (!value || typeof value !== 'object') return fail('stage must be an object');
  const input = value as Record<string, unknown>;
  const definition =
    MESH_STAGE_DEFINITIONS.find((d) => d.kind === input.kind) ?? fail('unknown stage kind');
  if (typeof input.enabled !== 'boolean') return fail('stage enabled flag must be boolean');
  if (input.methodVersion !== definition.methodVersion)
    return fail(`unsupported method version for ${definition.kind}`);
  if (!input.params || typeof input.params !== 'object')
    return fail('stage parameters are required');
  const params = input.params as Record<string, unknown>,
    keys = Object.keys(definition.params),
    required = keys.filter((k) => !definition.params[k].optional),
    optional = keys.filter((k) => definition.params[k].optional);
  if (
    Object.keys(params).some((k) => !keys.includes(k)) ||
    required.some((k) => !Object.hasOwn(params, k))
  )
    return fail(
      `${definition.kind} parameters must be exactly ${required.join(', ')}${optional.length ? `, optionally with ${optional.join(', ')}` : ''}`
    );
  const out: Params = {};
  for (const key of keys) {
    const spec = definition.params[key],
      v = params[key],
      where = `${definition.kind}.${key}`;
    if (spec.optional && !Object.hasOwn(params, key)) continue;
    if (spec.type === 'boolean') {
      if (typeof v !== 'boolean') return fail(`${where} must be true or false`);
      out[key] = v;
    } else if (spec.type === 'indices') {
      if (
        !Array.isArray(v) ||
        v.length > 100_000 ||
        v.some((x, i) => !Number.isSafeInteger(x) || x < 0 || (i > 0 && x <= v[i - 1]))
      )
        return fail(`${where} must be a strictly increasing list of non-negative integers`);
      out[key] = [...v];
    } else {
      if (
        typeof v !== 'number' ||
        !Number.isFinite(v) ||
        v < spec.min! ||
        v > spec.max! ||
        (spec.integer && !Number.isInteger(v))
      )
        return fail(
          `${where} must be ${spec.integer ? 'an integer ' : ''}in [${spec.min}, ${spec.max}]`
        );
      out[key] = v;
    }
  }
  return {
    kind: definition.kind,
    enabled: input.enabled,
    params: out,
    methodVersion: definition.methodVersion,
  };
}
export function validateRawSource(value: unknown): MeshRawSource {
  if (!value || typeof value !== 'object') return fail('raw source record must be an object');
  const r = value as Record<string, unknown>;
  const count = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
  const distance = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000;
  const reduction = r.reduction as Record<string, unknown> | undefined;
  if (
    typeof r.name !== 'string' ||
    !r.name.trim() ||
    r.name.length > 255 ||
    /[\u0000-\u001f\u007f]/.test(r.name) ||
    !count(r.bytes, 256 * 1024 * 1024) ||
    !count(r.vertices, 2_000_000) ||
    !count(r.triangles, 2_000_000) ||
    typeof r.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(r.sha256) ||
    !reduction ||
    Object.keys(reduction).length !== 2 ||
    !count(reduction.targetTriangles, MAX_STAGE_TRIANGLES) ||
    reduction.method !== DECIMATION_METHOD ||
    !distance(r.measuredMaxDeviationM) ||
    !distance(r.measuredRmsDeviationM) ||
    (r.measuredRmsDeviationM as number) > (r.measuredMaxDeviationM as number)
  )
    return fail('invalid raw source record');
  return {
    name: r.name,
    bytes: r.bytes as number,
    vertices: r.vertices as number,
    triangles: r.triangles as number,
    sha256: r.sha256,
    reduction: { targetTriangles: reduction.targetTriangles as number, method: DECIMATION_METHOD },
    measuredMaxDeviationM: r.measuredMaxDeviationM as number,
    measuredRmsDeviationM: r.measuredRmsDeviationM as number,
  };
}
/**
 * Saved chains are structural records: the root is validated like any imported mesh, stages must
 * be known kinds in canonical order, and the current mesh must share the root's source record.
 */
export const MIN_KNIT_SCALE_M = 0.0001;
export const MAX_KNIT_SCALE_M = 1;
export function validateMeshStageChain(
  value: unknown,
  current: ImportedMeshData,
  validateMesh: (value: unknown) => ImportedMeshData
): MeshStageChain {
  if (!value || typeof value !== 'object') return fail('chain must be an object');
  const input = value as Record<string, unknown>;
  if (input.version !== 1) return fail('unsupported chain version');
  const root = validateMesh(input.root);
  if (!Array.isArray(input.stages) || input.stages.length > MESH_STAGE_ORDER.length)
    return fail('invalid stage list');
  const stages = input.stages.map(validateStage);
  for (let i = 1; i < stages.length; i++)
    if (MESH_STAGE_ORDER.indexOf(stages[i].kind) <= MESH_STAGE_ORDER.indexOf(stages[i - 1].kind))
      return fail('stages must be unique kinds in canonical order');
  if (typeof input.resultSignature !== 'string' || !/^[0-9a-f]{16}$/.test(input.resultSignature))
    return fail('invalid result signature');
  const scale = input.knitScaleM;
  if (
    scale !== undefined &&
    (typeof scale !== 'number' || !(scale >= MIN_KNIT_SCALE_M && scale <= MAX_KNIT_SCALE_M))
  )
    return fail(
      `knit scale must be in [${MIN_KNIT_SCALE_M * 1000}, ${MAX_KNIT_SCALE_M * 1000}] mm`
    );
  const { centerMeters: _a, ...rootSource } = root.source,
    { centerMeters: _b, ...currentSource } = current.source;
  if (JSON.stringify(rootSource) !== JSON.stringify(currentSource))
    return fail('the current mesh must keep the root source record');
  return {
    version: 1,
    root,
    ...(input.raw !== undefined ? { raw: validateRawSource(input.raw) } : {}),
    stages,
    resultSignature: input.resultSignature,
    ...(scale !== undefined ? { knitScaleM: scale } : {}),
  };
}

export interface StageRun {
  mesh: ImportedMeshData;
  summaries: StageSummary[];
  signature: string;
}
/**
 * Run enabled stages from the root, in order, up to and including index `through` (default: all).
 * Deterministic: the same root and recipe reproduce the same mesh.
 */
export function runStageChain(
  root: ImportedMeshData,
  stages: readonly MeshStage[],
  options: { through?: number; context?: GenerationContext; knitScaleM?: number } = {}
): StageRun {
  let mesh = root;
  const summaries: StageSummary[] = [],
    last = Math.min(stages.length - 1, options.through ?? stages.length - 1);
  for (let i = 0; i <= last; i++) {
    const stage = stages[i];
    if (!stage.enabled) continue;
    const definition = stageDefinition(stage.kind),
      context = options.context && {
        cancelled: options.context.cancelled,
        progress: (fraction: number, label: string) =>
          options.context?.progress?.((i + fraction) / (last + 1), `${definition.label}: ${label}`),
      };
    const result = definition.run(
      mesh,
      stage.params,
      context,
      options.knitScaleM !== undefined ? { knitScaleM: options.knitScaleM } : {}
    );
    summaries.push({
      kind: stage.kind,
      inputVertices: mesh.positions.length / 3,
      inputTriangles: mesh.indices.length / 3,
      outputVertices: result.mesh.positions.length / 3,
      outputTriangles: result.mesh.indices.length / 3,
      measures: result.measures,
      notes: result.notes,
      ...(result.regions ? { regions: result.regions } : {}),
      ...(result.holes ? { holes: result.holes } : {}),
      ...(result.pieces ? { pieces: result.pieces } : {}),
      ...(result.spots ? { spots: result.spots } : {}),
      ...(result.chart ? { chart: result.chart } : {}),
    });
    mesh = result.mesh;
  }
  return { mesh, summaries, signature: recipeSignature(root, stages, options.knitScaleM) };
}

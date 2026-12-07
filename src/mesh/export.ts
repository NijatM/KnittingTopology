import type { ImportedMeshData } from '../core/types';
import { ANNOTATION_METHOD, type MeshAnnotations } from './annotate';
import type { StageSummary } from './stages';

/** Provenance lines written as file comments; plain ASCII without line breaks. */
export interface StageExportInfo {
  /** For example "stage 0 (root)" or "stage 2 of 2: reduce". */
  stage: string;
  /** One line per stage: kind, parameters and method version. */
  chain: string[];
  application: string;
}

function ascii(line: string): string {
  return line.replace(/[^\x20-\x7e]/g, '?');
}
function headerLines(mesh: ImportedMeshData, info: StageExportInfo): string[] {
  const s = mesh.source;
  return [
    `Knitting Topology mesh stage export (${info.application})`,
    `Source: ${s.name} (${s.format})`,
    `Stage: ${info.stage}`,
    ...info.chain.map((line) => `Recipe: ${line}`),
    `Units: ${s.unit}; coordinates restored to the source placement`,
    'Processed geometry; reported deviations are measured vertex-to-surface distances, not fabrication tolerances.',
  ].map(ascii);
}
/** Source-unit coordinates with the original placement restored. */
export function sourceCoordinates(mesh: ImportedMeshData): Float64Array {
  const out = new Float64Array(mesh.positions.length),
    { centerMeters, scaleToMeters } = mesh.source;
  for (let i = 0; i < out.length; i++)
    out[i] = (mesh.positions[i] + centerMeters[i % 3]) / scaleToMeters;
  return out;
}

function annotationLines(mesh: ImportedMeshData, a: MeshAnnotations): string[] {
  const unit = mesh.source.unit,
    length = Number((a.minCreaseLineM / mesh.source.scaleToMeters).toPrecision(6));
  return [
    `Annotations (${ANNOTATION_METHOD}), measured on this mesh: ${a.boundary.length} boundary, ${a.cut.length} cut and ${a.crease.length} crease polylines; ${a.corners.length} chart corners`,
    'Cut: boundary runs that coincide with another boundary run (chart cuts and unwelded seams); boundary: the other boundary runs',
    `Crease: edges with a dihedral angle of at least ${Number(((a.creaseAngleRad * 180) / Math.PI).toPrecision(6))} degrees, chained into lines; lines shorter than ${length} ${unit} ignored as noise`,
    'Corners: boundary vertices at the UV rectangle corners (0,0), (1,0), (1,1), (0,1)',
  ];
}
/** 15 significant digits: removes unit-conversion noise (relative 1e-16) without losing data. */
const decimal = (value: number) => `${Number(value.toPrecision(15))}`;
/** Wavefront OBJ: 15-significant-digit decimals, UVs when present, 1-based triangle faces; with
 * annotations, faces in group `surface` and boundary, cut and crease polylines (`l`) and chart
 * corners (`p`) in named groups. */
export function exportStageObj(
  mesh: ImportedMeshData,
  info: StageExportInfo,
  annotations?: MeshAnnotations
): string {
  const p = sourceCoordinates(mesh),
    lines = [
      ...headerLines(mesh, info),
      ...(annotations ? annotationLines(mesh, annotations).map(ascii) : []),
    ].map((line) => `# ${line}`);
  for (let v = 0; v < p.length / 3; v++)
    lines.push(`v ${decimal(p[v * 3])} ${decimal(p[v * 3 + 1])} ${decimal(p[v * 3 + 2])}`);
  if (mesh.uvs)
    for (let v = 0; v < mesh.uvs.length / 2; v++)
      lines.push(`vt ${mesh.uvs[v * 2]} ${mesh.uvs[v * 2 + 1]}`);
  if (annotations) lines.push('g surface');
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t] + 1, mesh.indices[t + 1] + 1, mesh.indices[t + 2] + 1];
    lines.push(mesh.uvs ? `f ${a}/${a} ${b}/${b} ${c}/${c}` : `f ${a} ${b} ${c}`);
  }
  if (annotations) {
    for (const group of ['boundary', 'cut', 'crease'] as const)
      if (annotations[group].length)
        lines.push(
          `g ${group}`,
          ...annotations[group].map((line) => `l ${line.map((v) => v + 1).join(' ')}`)
        );
    if (annotations.corners.length)
      lines.push('g corners', `p ${annotations.corners.map((v) => v + 1).join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

const FLAG_NAMES = ['boundary', 'cut', 'crease', 'corner'] as const;
/** Binary little-endian PLY 1.0 with double-precision vertices, UVs (texture_u, texture_v) when
 * present and int32 triangle lists; with annotations, per-vertex 0/1 flags and per-face chart scale. */
export function exportStagePly(
  mesh: ImportedMeshData,
  info: StageExportInfo,
  annotations?: MeshAnnotations
): ArrayBuffer {
  const p = sourceCoordinates(mesh),
    vertices = p.length / 3,
    triangles = mesh.indices.length / 3,
    uv = mesh.uvs,
    flags = annotations?.flags,
    scale = annotations?.scaleMin && annotations.scaleMax ? annotations : undefined,
    toUnit = 1 / mesh.source.scaleToMeters;
  const header = new TextEncoder().encode(
    [
      'ply',
      'format binary_little_endian 1.0',
      ...headerLines(mesh, info).map((line) => `comment ${line}`),
      ...(annotations
        ? [
            ...annotationLines(mesh, annotations),
            'Vertex flags boundary, cut, crease, corner: 1 when the vertex lies on such a line or is a corner',
            ...(scale
              ? [
                  `Face scale_min, scale_max: chart Jacobian singular values in ${mesh.source.unit} per UV unit; 0 for flipped or degenerate UV triangles`,
                ]
              : []),
          ].map((line) => `comment ${ascii(line)}`)
        : []),
      `element vertex ${vertices}`,
      'property double x',
      'property double y',
      'property double z',
      ...(uv ? ['property double texture_u', 'property double texture_v'] : []),
      ...(flags ? FLAG_NAMES.map((name) => `property uchar ${name}`) : []),
      `element face ${triangles}`,
      'property list uchar int vertex_indices',
      ...(scale ? ['property float scale_min', 'property float scale_max'] : []),
      'end_header',
      '',
    ].join('\n')
  );
  const vertexBytes = 24 + (uv ? 16 : 0) + (flags ? 4 : 0),
    faceBytes = 13 + (scale ? 8 : 0),
    data = new ArrayBuffer(header.length + vertices * vertexBytes + triangles * faceBytes),
    view = new DataView(data);
  new Uint8Array(data).set(header);
  let o = header.length;
  for (let v = 0; v < vertices; v++) {
    for (let k = 0; k < 3; k++, o += 8) view.setFloat64(o, p[v * 3 + k], true);
    if (uv) for (let k = 0; k < 2; k++, o += 8) view.setFloat64(o, uv[v * 2 + k], true);
    if (flags) for (let bit = 0; bit < 4; bit++) view.setUint8(o++, (flags[v] >> bit) & 1);
  }
  for (let t = 0; t < triangles; t++) {
    view.setUint8(o++, 3);
    for (let k = 0; k < 3; k++, o += 4) view.setInt32(o, mesh.indices[t * 3 + k], true);
    if (scale) {
      view.setFloat32(o, scale.scaleMin![t] * toUnit, true);
      view.setFloat32(o + 4, scale.scaleMax![t] * toUnit, true);
      o += 8;
    }
  }
  return data;
}

export const STAGE_REPORT_FORMAT = 'knitting-topology-mesh-stage-report';
/** Short JSON stage report: recipe lines, per-stage counts, measures and notes; no per-element data. */
export function stageReportJson(
  mesh: ImportedMeshData,
  info: StageExportInfo,
  summaries: readonly StageSummary[],
  options: { knitScaleM?: number; annotations?: MeshAnnotations } = {}
): string {
  const a = options.annotations;
  return `${JSON.stringify(
    {
      format: STAGE_REPORT_FORMAT,
      version: 1,
      application: info.application,
      source: { name: mesh.source.name, format: mesh.source.format, unit: mesh.source.unit },
      stage: info.stage,
      recipe: info.chain,
      knitScaleM: options.knitScaleM ?? null,
      note: 'Lengths in meters (units m), areas in square meters (units m²); measured on the processed geometry, not fabrication tolerances.',
      result: {
        vertices: mesh.positions.length / 3,
        triangles: mesh.indices.length / 3,
        uvs: !!mesh.uvs,
      },
      stages: summaries.map((s) => ({
        kind: s.kind,
        input: { vertices: s.inputVertices, triangles: s.inputTriangles },
        output: { vertices: s.outputVertices, triangles: s.outputTriangles },
        measures: s.measures,
        notes: s.notes,
        ...(s.regions ? { regions: s.regions.length } : {}),
        ...(s.holes ? { holes: s.holes.length } : {}),
      })),
      ...(a
        ? {
            annotations: {
              method: ANNOTATION_METHOD,
              boundaryPolylines: a.boundary.length,
              cutPolylines: a.cut.length,
              creasePolylines: a.crease.length,
              corners: a.corners.length,
              creaseAngleDeg: (a.creaseAngleRad * 180) / Math.PI,
              minCreaseLineM: a.minCreaseLineM,
              ...(a.scaleMin ? { flippedOrDegenerateChartTriangles: a.flippedTriangles } : {}),
            },
          }
        : {}),
    },
    null,
    2
  )}\n`;
}

/** Binary STL with float32 coordinates (format precision) and computed unit facet normals. */
export function exportStageStl(mesh: ImportedMeshData, info: StageExportInfo): ArrayBuffer {
  const p = sourceCoordinates(mesh),
    triangles = mesh.indices.length / 3,
    data = new ArrayBuffer(84 + triangles * 50),
    view = new DataView(data),
    title = ascii(`Knitting Topology ${info.stage}; units ${mesh.source.unit}`).slice(0, 80);
  // A binary header must not begin with "solid", which some readers take for ASCII STL.
  new Uint8Array(data).set(new TextEncoder().encode(title));
  view.setUint32(80, triangles, true);
  for (let t = 0; t < triangles; t++) {
    const o = 84 + t * 50,
      [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t * 3 + k] * 3);
    const ux = p[b] - p[a],
      uy = p[b + 1] - p[a + 1],
      uz = p[b + 2] - p[a + 2],
      vx = p[c] - p[a],
      vy = p[c + 1] - p[a + 1],
      vz = p[c + 2] - p[a + 2],
      n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx],
      length = Math.hypot(...n);
    n.forEach((value, i) => view.setFloat32(o + i * 4, length > 0 ? value / length : 0, true));
    [a, b, c].forEach((v, k) => {
      for (let i = 0; i < 3; i++) view.setFloat32(o + 12 + k * 12 + i * 4, p[v + i], true);
    });
  }
  return data;
}

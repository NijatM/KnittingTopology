import type { GenerationContext } from '../core/types';
import type { ImportLog } from './import-log';
import {
  checkpoint,
  compactVertices,
  decimal,
  decodeText,
  fail,
  MAX_RAW_TRIANGLES,
  MAX_RAW_VERTICES,
  textLines,
  triangulateFace,
} from './parse-common';

export const OBJ_NOTES = [
  'OBJ position indices are preserved; coincident declared vertices are not welded. Normals and materials are ignored; compatible per-position UVs are retained.',
  'Planar simple polygons use ear clipping; relative planarity/intersection tolerance 1e-10; maximum 256 sides.',
];
export const LEGACY_OBJ_NOTE =
  'OBJ position indices are preserved; coincident declared vertices are not welded. Normals, UVs and materials are ignored.';
export const UV_AVAILABLE_NOTE =
  'Complete single-valued OBJ texture coordinates were retained; rectangular chart suitability requires separate validation.';
export const UV_UNAVAILABLE_NOTE =
  'A complete single-valued OBJ UV chart was unavailable: missing, invalid, unsupported or seamed texture coordinates remain inspection-only.';
export const IGNORED_OBJ_STATEMENTS = ['vt', 'vn', 'o', 'g', 's', 'usemtl', 'mtllib'];
const INDEX = /^[+-]?\d+$/;

interface PendingFace {
  /** Resolved zero-based position indices (may point forward until the file is read). */
  vertices: number[];
  uvs: ([number, number] | null)[];
  forward: boolean;
}

/** OBJ polygon faces in source units; tolerant of the deviations listed in the import log. */
export function parseObj(
  data: ArrayBuffer,
  log: ImportLog,
  context?: GenerationContext
): { positions: number[]; indices: number[]; notes: string[]; uvs?: number[] } {
  const text = decodeText(data, log),
    positions: number[] = [],
    texture: ([number, number] | null)[] = [],
    faces: PendingFace[] = [],
    ignored = new Set<string>();
  const invalid: number[] = [];
  let estimatedTriangles = 0,
    continuation = '';
  for (const entry of textLines(text, log)) {
    if (entry.line % 256 === 1) checkpoint(context, (entry.offset / text.length) * 0.6);
    const comment = entry.text.indexOf('#');
    let line = (comment >= 0 ? entry.text.slice(0, comment) : entry.text).replace(/[ \t]+$/g, '');
    if (continuation) {
      line = `${continuation} ${line}`.trim();
      continuation = '';
    }
    if (line.endsWith('\\')) {
      continuation = line.slice(0, -1);
      log.add('obj-line-continuations-joined');
      continue;
    }
    if (!line) continue;
    const tokens = line.split(/[ \t]+/),
      command = tokens.shift()!;
    if (command === 'v') {
      if (positions.length / 3 >= MAX_RAW_VERTICES) return fail('vertex limit exceeded');
      const xyz = tokens.slice(0, 3).map(decimal);
      if (tokens.length === 4) {
        const w = decimal(tokens[3]);
        if (w !== 1) log.add('obj-vertex-weights-ignored');
        if (!Number.isFinite(w)) xyz.push(NaN);
      } else if (tokens.length === 6 || tokens.length === 7) {
        log.add('obj-vertex-colors-ignored');
      } else if (tokens.length !== 3) xyz.push(NaN);
      if (xyz.some((value) => !Number.isFinite(value))) {
        invalid.push(positions.length / 3);
        positions.push(NaN, NaN, NaN);
      } else positions.push(xyz[0], xyz[1], xyz[2]);
    } else if (command === 'vt') {
      if (texture.length >= MAX_RAW_VERTICES) return fail('texture-coordinate limit exceeded');
      const values = tokens.map(decimal);
      texture.push(
        values.length < 1 ||
          values.length > 3 ||
          values.some((v) => !Number.isFinite(v) || Math.abs(v) > 1e9) ||
          (values.length === 3 && values[2] !== 0)
          ? null
          : [values[0], values[1] ?? 0]
      );
    } else if (command === 'f') {
      if (tokens.length < 3) {
        log.add('faces-dropped-too-few-vertices');
        continue;
      }
      if ((estimatedTriangles += tokens.length - 2) > MAX_RAW_TRIANGLES)
        return fail('triangle limit exceeded');
      const count = positions.length / 3,
        face: PendingFace = { vertices: [], uvs: [], forward: false };
      let valid = true;
      for (const token of tokens) {
        const fields = token.split('/');
        if (
          fields.length > 3 ||
          !fields[0] ||
          fields.some((field, i) =>
            field
              ? !INDEX.test(field) || Number(field) === 0 || !Number.isSafeInteger(Number(field))
              : i !== 1 || fields.length !== 3
          )
        ) {
          valid = false;
          break;
        }
        const index = Number(fields[0]),
          resolved = index > 0 ? index - 1 : count + index;
        if (resolved < 0) {
          valid = false;
          break;
        }
        if (resolved >= count) face.forward = true;
        const textureIndex = fields[1] ? Number(fields[1]) : 0,
          resolvedTexture = textureIndex > 0 ? textureIndex - 1 : texture.length + textureIndex;
        face.vertices.push(resolved);
        face.uvs.push(
          textureIndex !== 0 && resolvedTexture >= 0 && resolvedTexture < texture.length
            ? texture[resolvedTexture]
            : null
        );
      }
      if (valid) faces.push(face);
      else log.add('faces-dropped-invalid-reference');
    } else if (IGNORED_OBJ_STATEMENTS.includes(command)) ignored.add(command);
    else log.add('obj-statements-ignored');
  }
  if (continuation) log.add('obj-statements-ignored');
  const vertexCount = positions.length / 3,
    invalidVertex = new Uint8Array(vertexCount);
  for (const v of invalid) invalidVertex[v] = 1;
  const assignedUV = new Map<number, [number, number]>(),
    budget = { work: 0 };
  let indices: number[] = [],
    compatibleUV = true;
  for (let f = 0; f < faces.length; f++) {
    if (f % 256 === 0) checkpoint(context, 0.6 + (f / faces.length) * 0.3, 'Triangulating faces');
    const face = faces[f];
    if (face.vertices.some((v) => v >= vertexCount || invalidVertex[v])) {
      log.add('faces-dropped-invalid-reference');
      continue;
    }
    if (face.forward) log.add('obj-forward-references-resolved');
    face.vertices.forEach((v, i) => {
      const uv = face.uvs[i];
      if (!uv) compatibleUV = false;
      else {
        const previous = assignedUV.get(v);
        if (previous && (previous[0] !== uv[0] || previous[1] !== uv[1])) compatibleUV = false;
        else assignedUV.set(v, uv);
      }
    });
    for (const v of triangulateFace(face.vertices, positions, budget, log, context))
      indices.push(v);
  }
  let uvs =
    compatibleUV && assignedUV.size === vertexCount - invalid.length && texture.length > 0
      ? Array.from({ length: vertexCount }, (_, i) => assignedUV.get(i) ?? [0, 0]).flat()
      : undefined;
  let kept = positions;
  if (invalid.length) {
    const compact = compactVertices(positions, indices, invalidVertex, uvs);
    kept = compact.positions;
    indices = compact.indices;
    uvs = compact.uvs;
    log.add('invalid-vertices-dropped', compact.dropped);
  }
  return {
    positions: kept,
    indices,
    ...(uvs ? { uvs } : {}),
    notes: [
      ...OBJ_NOTES,
      uvs ? UV_AVAILABLE_NOTE : UV_UNAVAILABLE_NOTE,
      ...(ignored.size
        ? [`Ignored appearance/group statements: ${[...ignored].sort().join(', ')}.`]
        : []),
    ],
  };
}

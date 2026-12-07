import type { GenerationContext } from '../core/types';
import type { ImportLog } from './import-log';
import {
  checkpoint,
  compactVertices,
  decodeText,
  fail,
  MAX_RAW_TRIANGLES,
  MAX_RAW_VERTICES,
  triangulateFace,
} from './parse-common';

export const PLY_NOTES = [
  'PLY vertex indices are preserved; coincident declared vertices are not welded. Normals, colours, texture coordinates and other properties are ignored.',
  'Planar simple polygons use ear clipping; relative planarity/intersection tolerance 1e-10; maximum 256 sides.',
];

type Scalar = 'int8' | 'uint8' | 'int16' | 'uint16' | 'int32' | 'uint32' | 'float32' | 'float64';
const SCALARS: Readonly<Record<string, Scalar>> = {
  char: 'int8',
  int8: 'int8',
  uchar: 'uint8',
  uint8: 'uint8',
  short: 'int16',
  int16: 'int16',
  ushort: 'uint16',
  uint16: 'uint16',
  int: 'int32',
  int32: 'int32',
  uint: 'uint32',
  uint32: 'uint32',
  float: 'float32',
  float32: 'float32',
  double: 'float64',
  float64: 'float64',
};
const SIZE: Readonly<Record<Scalar, number>> = {
  int8: 1,
  uint8: 1,
  int16: 2,
  uint16: 2,
  int32: 4,
  uint32: 4,
  float32: 4,
  float64: 8,
};
interface Property {
  name: string;
  type: Scalar;
  /** List properties carry a count type. */
  countType?: Scalar;
}
interface Element {
  name: string;
  count: number;
  properties: Property[];
}
const MAX_LIST_LENGTH = 65536;

function readScalar(view: DataView, offset: number, type: Scalar, little: boolean): number {
  switch (type) {
    case 'int8':
      return view.getInt8(offset);
    case 'uint8':
      return view.getUint8(offset);
    case 'int16':
      return view.getInt16(offset, little);
    case 'uint16':
      return view.getUint16(offset, little);
    case 'int32':
      return view.getInt32(offset, little);
    case 'uint32':
      return view.getUint32(offset, little);
    case 'float32':
      return view.getFloat32(offset, little);
    case 'float64':
      return view.getFloat64(offset, little);
  }
}

/** Header lines are ASCII; returns the elements and the byte offset of the body. */
function readHeader(data: ArrayBuffer): {
  format: 'ascii' | 'binary_little_endian' | 'binary_big_endian';
  elements: Element[];
  bodyOffset: number;
} {
  const bytes = new Uint8Array(data),
    limit = Math.min(bytes.length, 65536);
  let end = -1;
  for (let i = 0; i + 10 <= limit; i++)
    if (
      bytes[i] === 0x65 &&
      new TextDecoder('latin1').decode(bytes.subarray(i, i + 10)) === 'end_header' &&
      (i === 0 || bytes[i - 1] === 0x0a || bytes[i - 1] === 0x0d)
    ) {
      end = i + 10;
      break;
    }
  if (end < 0) return fail('PLY header must end with end_header within 65536 bytes');
  if (bytes[end] === 0x0d) end++;
  if (bytes[end] === 0x0a) end++;
  const lines = new TextDecoder('latin1')
    .decode(bytes.subarray(0, end))
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0] !== 'ply') return fail('PLY files must begin with "ply"');
  let format: 'ascii' | 'binary_little_endian' | 'binary_big_endian' | undefined;
  const elements: Element[] = [];
  for (const line of lines.slice(1, -1)) {
    const tokens = line.split(/\s+/);
    if (tokens[0] === 'format') {
      if (
        (tokens[1] !== 'ascii' &&
          tokens[1] !== 'binary_little_endian' &&
          tokens[1] !== 'binary_big_endian') ||
        tokens[2] !== '1.0'
      )
        return fail('unsupported PLY format line');
      format = tokens[1];
    } else if (tokens[0] === 'element') {
      const count = Number(tokens[2]);
      if (tokens.length !== 3 || !Number.isSafeInteger(count) || count < 0)
        return fail('invalid PLY element declaration');
      elements.push({ name: tokens[1], count, properties: [] });
    } else if (tokens[0] === 'property') {
      const element = elements.at(-1) ?? fail('PLY property before any element');
      if (tokens[1] === 'list') {
        const countType = SCALARS[tokens[2]],
          type = SCALARS[tokens[3]];
        if (tokens.length !== 5 || !countType || !type || countType.startsWith('float'))
          return fail('invalid PLY list property');
        element.properties.push({ name: tokens[4], type, countType });
      } else {
        const type = SCALARS[tokens[1]];
        if (tokens.length !== 3 || !type) return fail('invalid PLY property');
        element.properties.push({ name: tokens[2], type });
      }
    } else if (tokens[0] !== 'comment' && tokens[0] !== 'obj_info')
      return fail(`unsupported PLY header line '${tokens[0]}'`);
  }
  if (!format) return fail('PLY header lacks a format line');
  return { format, elements, bodyOffset: end };
}

/** Sequential value source over an ASCII body or a binary DataView. */
interface Reader {
  scalar(type: Scalar): number;
}
function binaryReader(
  view: DataView,
  offset: number,
  little: boolean
): Reader & { offset: number } {
  return {
    offset,
    scalar(type) {
      if (this.offset + SIZE[type] > view.byteLength) return fail('PLY binary body is truncated');
      const value = readScalar(view, this.offset, type, little);
      this.offset += SIZE[type];
      return value;
    },
  };
}
function asciiReader(text: string): Reader {
  let position = 0;
  return {
    scalar(type) {
      while (position < text.length && text.charCodeAt(position) <= 32) position++;
      const start = position;
      while (position < text.length && text.charCodeAt(position) > 32) position++;
      if (start === position) return fail('PLY ASCII body is truncated');
      const value = Number(text.slice(start, position));
      if (!type.startsWith('float') && !Number.isInteger(value)) return NaN;
      return value;
    },
  };
}

/**
 * PLY 1.0 (ASCII, binary little- or big-endian). Vertex x, y, z and face index lists are read;
 * other elements and properties are skipped and counted. Faces may precede vertices.
 */
export function parsePly(
  data: ArrayBuffer,
  log: ImportLog,
  context?: GenerationContext
): { positions: number[]; indices: number[]; format: 'ply-ascii' | 'ply-binary'; notes: string[] } {
  const { format, elements, bodyOffset } = readHeader(data);
  const vertexElement = elements.find((e) => e.name === 'vertex'),
    faceElement = elements.find((e) => e.name === 'face');
  if (!vertexElement || !faceElement) return fail('PLY requires vertex and face elements');
  const axes = ['x', 'y', 'z'].map((name) =>
    vertexElement.properties.findIndex((p) => p.name === name && !p.countType)
  );
  if (axes.some((i) => i < 0)) return fail('PLY vertices require scalar x, y and z properties');
  const indexProperty = faceElement.properties.findIndex(
    (p) => (p.name === 'vertex_indices' || p.name === 'vertex_index') && p.countType
  );
  if (indexProperty < 0) return fail('PLY faces require a vertex_indices list property');
  if (vertexElement.count > MAX_RAW_VERTICES) return fail('vertex limit exceeded');
  if (faceElement.count > MAX_RAW_TRIANGLES) return fail('triangle limit exceeded');
  log.add(
    'ply-elements-ignored',
    elements.filter((e) => e !== vertexElement && e !== faceElement).length
  );
  log.add(
    'ply-properties-ignored',
    vertexElement.properties.length - 3 + faceElement.properties.length - 1
  );
  const binary = format !== 'ascii';
  if (binary) {
    // Every record needs at least one byte per scalar; reject hostile counts before reading.
    let minimum = 0;
    for (const element of elements)
      minimum +=
        element.count * element.properties.reduce((s, p) => s + SIZE[p.countType ?? p.type], 0);
    if (minimum > data.byteLength - bodyOffset) return fail('PLY binary body is truncated');
  }
  const reader = binary
    ? binaryReader(new DataView(data), bodyOffset, format === 'binary_little_endian')
    : asciiReader(decodeText(data.slice(bodyOffset), log));
  const positions: number[] = [],
    faces: number[][] = [];
  let invalidFaces = 0,
    estimatedTriangles = 0;
  const invalid: number[] = [];
  for (const element of elements) {
    for (let r = 0; r < element.count; r++) {
      if (r % 1024 === 0) checkpoint(context, 0.6 * (r / Math.max(1, element.count)));
      const record = element.properties.map((property) => {
        if (!property.countType) return reader.scalar(property.type);
        const length = reader.scalar(property.countType);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LIST_LENGTH)
          return fail('invalid PLY list length');
        const values: number[] = [];
        for (let i = 0; i < length; i++) values.push(reader.scalar(property.type));
        return values;
      });
      if (element === vertexElement) {
        const xyz = axes.map((i) => record[i] as number);
        if (xyz.some((v) => !Number.isFinite(v))) {
          invalid.push(r);
          positions.push(NaN, NaN, NaN);
        } else positions.push(...xyz.map((v) => (v === 0 ? 0 : v)));
      } else if (element === faceElement) {
        const face = record[indexProperty] as number[];
        if (face.length < 3) {
          log.add('faces-dropped-too-few-vertices');
          continue;
        }
        if ((estimatedTriangles += face.length - 2) > MAX_RAW_TRIANGLES)
          return fail('triangle limit exceeded');
        faces.push(face);
      }
    }
  }
  const vertexCount = positions.length / 3,
    invalidVertex = new Uint8Array(vertexCount),
    budget = { work: 0 };
  for (const v of invalid) invalidVertex[v] = 1;
  let indices: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    if (f % 256 === 0) checkpoint(context, 0.6 + (f / faces.length) * 0.3, 'Triangulating faces');
    const face = faces[f];
    if (
      face.some((v) => !Number.isSafeInteger(v) || v < 0 || v >= vertexCount || invalidVertex[v])
    ) {
      invalidFaces++;
      continue;
    }
    for (const v of triangulateFace(face, positions, budget, log, context)) indices.push(v);
  }
  log.add('faces-dropped-invalid-reference', invalidFaces);
  let kept = positions;
  if (invalid.length) {
    const compact = compactVertices(positions, indices, invalidVertex);
    kept = compact.positions;
    indices = compact.indices;
    log.add('invalid-vertices-dropped', compact.dropped);
  }
  return {
    positions: kept,
    indices,
    format: binary ? 'ply-binary' : 'ply-ascii',
    notes: [...PLY_NOTES],
  };
}
